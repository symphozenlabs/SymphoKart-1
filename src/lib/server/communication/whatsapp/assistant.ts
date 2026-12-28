/**
 * The WhatsApp product assistant: one incoming message in, the bot's
 * replies written to the chat. The channel (today the test chat page in
 * the merchant admin, later a real WhatsApp number) only calls receive().
 *
 * The owner's products go live when they say yes. A Manager's or Catalog
 * staff member's product is saved hidden and waits for the owner's approval.
 */
import { eq } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { storeProfiles, type WhatsappDraft } from '$lib/server/db/schema-store';
import { geminiReady, GeminiError, type GeminiImage } from '$lib/server/ai/gemini';
import { addTokens, returnChat, takeChat } from '$lib/server/ai/usage';
import { categoryOptions } from '$lib/server/commerce/categories';
import {
	deleteProduct,
	getProduct,
	hsnInUse,
	setProductStatus
} from '$lib/server/commerce/products';
import { mainImageKey } from '$lib/server/commerce/images';
import { audit } from '$lib/server/platform-ops/audit';
import { putObject, readObject, storageMode } from '$lib/server/storage/objects';
import { MAX_IMAGE_BYTES, MAX_IMAGES_PER_PRODUCT, sniffImage } from '$lib/commerce/images';
import { hsnItemName, hsnItemsFor } from '$lib/tenant/hsn-rates';
import type { MerchantAccess } from '$lib/identity/merchant-access';
import {
	askText,
	clipText,
	command,
	emptyFields,
	greeting,
	numberAnswer,
	plainNumber,
	waitAction,
	WAIT_CODES,
	isWaLanguage,
	mergeReading,
	missingFields,
	pickButton,
	previewText,
	readAmount,
	readButton,
	saidNumber,
	scriptLanguage,
	stockAfter,
	wavSeconds,
	STOCK_ACTIONS,
	WA_AUDIO_MAX_BYTES,
	WA_AUDIO_MAX_SECONDS,
	WA_LANGUAGES,
	WA_OPEN,
	WA_PHOTOS_TO_AI,
	WA_TEXT_MAX,
	WORDS,
	type StockAction,
	type WaButton,
	type WaButtonAction,
	type WaFields,
	type WaLanguage,
	type WaReading
} from '$lib/commerce/whatsapp';
import { readMessage } from './ai';
import {
	addMessage,
	chatIsEmpty,
	claimButton,
	claimDraft,
	clearButtons,
	draftWords,
	dropButton,
	forgetPhotos,
	getDraft,
	lastLanguage,
	latestButtons,
	openDraft,
	personName,
	setMessage,
	startDraft,
	storeOwner,
	updateDraft
} from './chat';
import { dropMadeCategory, dropPhotos, saveDraftAsProduct } from './publish';
import {
	changeStock,
	itemsForAi,
	pickVariant,
	storeItems,
	variantNow,
	type StoreItem,
	type StoreVariant
} from './stock';

export type WaSender = { storeId: string; userId: string; access: MerchantAccess };

export type WaIncoming =
	| { type: 'text'; text: string }
	| { type: 'image'; bytes: Uint8Array<ArrayBuffer> }
	| { type: 'audio'; bytes: Uint8Array<ArrayBuffer> }
	| { type: 'button'; id: string };

/** Photos sent to the AI with a message: enough to see the product, well under Google's limit. */
const AI_PHOTO_BYTES = 3_500_000;
const AI_PHOTOS_TOTAL = 8_000_000;

/** Who may use the assistant: the people who can add products in the admin. */
const CAN_USE: MerchantAccess[] = ['owner', 'manager', 'catalog'];

export async function receive(who: WaSender, msg: WaIncoming): Promise<void> {
	if (!CAN_USE.includes(who.access)) return;
	if (msg.type === 'image') return onPhoto(who, msg.bytes);
	if (msg.type === 'audio') return onVoice(who, msg.bytes);
	if (msg.type === 'button') return onButton(who, msg.id);
	return onText(who, msg.text);
}

/** A button that remembers its language, so the answer to a tap is in it too. */
type Tagged = WaButton & { lang: WaLanguage };
const tag = (lang: WaLanguage, buttons: WaButton[]): Tagged[] =>
	buttons.map((b) => ({ ...b, lang }));

const reply = (who: WaSender, body: string, draftId?: string | null, buttons?: Tagged[]) =>
	addMessage(who.storeId, who.userId, { direction: 'out', body, draftId, buttons });

// ---------------------------------------------------------------------------
// Incoming
// ---------------------------------------------------------------------------

async function onPhoto(who: WaSender, bytes: Uint8Array<ArrayBuffer>) {
	const open = await openDraft(who.storeId, who.userId);
	const lang = open ? lang_(open) : await lastLanguage(who.storeId, who.userId);
	const w = WORDS[lang];
	const kind = sniffImage(bytes);
	if (!kind || bytes.byteLength > MAX_IMAGE_BYTES) return void (await reply(who, w.badPhoto));
	if (storageMode() === 'off') return void (await reply(who, w.failed));

	const draft = open ?? (await startDraft(who.storeId, who.userId, lang));
	if (draft.photos.length >= MAX_IMAGES_PER_PRODUCT)
		return void (await reply(who, w.tooManyPhotos, draft.id));

	const key = `stores/${who.storeId}/whatsapp/${draft.id}/${crypto.randomUUID()}.${kind.ext}`;
	await putObject(key, bytes, kind.contentType);
	const photos = [...draft.photos, { key, contentType: kind.contentType, size: bytes.byteLength }];
	await updateDraft(who.storeId, draft.id, { photos });
	await addMessage(who.storeId, who.userId, {
		direction: 'in',
		kind: 'image',
		body: '',
		mediaKey: key,
		draftId: draft.id
	});

	const now = { ...draft, photos };
	if (draft.status === 'review') return showPreview(who, now);
	// Then the next question, in the same message.
	return askAgain(who, now, w.photosSoFar(photos.length));
}

async function onText(who: WaSender, raw: string) {
	const text = raw.trim().slice(0, WA_TEXT_MAX);
	if (!text) return;
	const draft = await openDraft(who.storeId, who.userId);
	const lang =
		(draft ? lang_(draft) : null) ??
		scriptLanguage(text) ??
		(await lastLanguage(who.storeId, who.userId));
	const messageId = await addMessage(who.storeId, who.userId, {
		direction: 'in',
		body: text,
		draftId: draft?.id
	});

	const last = await latestButtons(who.storeId, who.userId);

	// "How many?" was asked for a stock change: a number answers it.
	const wait = last?.buttons.map((b) => readButton(b.id)).find((b) => b?.action === 'stockwait');
	const n = plainNumber(text);
	if (wait && n !== null) return answerStock(who, wait.id, wait.arg, n, lang);

	// "hi", "menu": what the assistant can do, or the question in progress.
	const hi = greeting(text);
	if (hi && draft) return askAgain(who, draft);
	if (hi) return showMenu(who, hi === 'same' ? lang : hi, 'hello');

	// A plain number answers the question asked about the product, with no AI.
	if (draft && n !== null) {
		const [inUse, includesGst] = await Promise.all([
			hsnInUse(who.storeId),
			pricesIncludeGst(who.storeId)
		]);
		const next = numberAnswer(draft.fields as WaFields, text, {
			includesGst,
			storeRates: inUse.rates
		});
		if (next) return saveFields(who, draft, next);
	}

	// "1", "yes" or "cancel" mean a button on the last message that has them.
	const picked = last ? pickButton(text, last.buttons) : null;
	if (picked) return onButton(who, picked.id, false);
	if (wait) return void (await reply(who, WORDS[lang].typeNumber));

	const cmd = command(text);
	if (cmd && draft) {
		if (cmd === 'cancel') return cancel(who, draft);
		if (cmd === 'change') return void (await reply(who, WORDS[lang].changeWhat, draft.id));
		if (draft.status === 'review') return confirm(who, draft);
		return askAgain(who, draft);
	}
	if (cmd) return showMenu(who, lang, 'notSure');
	return understand(who, draft, lang, { text, audio: null, messageId });
}

async function onVoice(who: WaSender, bytes: Uint8Array<ArrayBuffer>) {
	const draft = await openDraft(who.storeId, who.userId);
	const lang = draft ? lang_(draft) : await lastLanguage(who.storeId, who.userId);
	const seconds = bytes.byteLength <= WA_AUDIO_MAX_BYTES ? wavSeconds(bytes) : null;
	if (seconds === null) return void (await reply(who, WORDS[lang].badVoice, draft?.id));
	if (seconds > WA_AUDIO_MAX_SECONDS + 1)
		return void (await reply(who, WORDS[lang].tooLong, draft?.id));
	const messageId = await addMessage(who.storeId, who.userId, {
		direction: 'in',
		kind: 'audio',
		body: '',
		durationSec: Math.max(1, Math.round(seconds)),
		draftId: draft?.id
	});
	const audio = { mimeType: 'audio/wav', data: Buffer.from(bytes).toString('base64') };
	return understand(who, draft, lang, { text: '', audio, messageId });
}

const isStockAction = (a: WaButtonAction): a is StockAction =>
	(STOCK_ACTIONS as readonly string[]).includes(a);

/**
 * The language a message's buttons were written in, so the answer to a tap
 * matches it: a stock change has no draft to remember the language.
 */
function buttonsLanguage(buttons: WaButton[]): WaLanguage | null {
	const tagged = buttons.find((b) => isWaLanguage(b.lang))?.lang;
	if (isWaLanguage(tagged)) return tagged;
	const fixed = (l: WaLanguage) => {
		const w = WORDS[l];
		return [w.stockNo, w.newProduct, w.noCategory, ...Object.values(w.buttons)];
	};
	for (const b of buttons) {
		const langs = WA_LANGUAGES.filter((l) => fixed(l).includes(b.title));
		if (langs.length === 1) return langs[0]!;
	}
	return null;
}

/**
 * A tapped button, or a typed reply that picked one (echo false: the typed
 * text is already in the chat). Each button acts once.
 */
async function onButton(who: WaSender, id: string, echo = true) {
	const b = readButton(id);
	if (!b) return;
	const { storeId, userId } = who;
	const open = await openDraft(storeId, userId);
	const had = await claimButton(storeId, userId, id);
	const myLang =
		(had && buttonsLanguage(had)) || (open ? lang_(open) : await lastLanguage(storeId, userId));
	const title = had?.find((x) => x.id === id)?.title;
	if (!title) return void (await reply(who, WORDS[myLang].handled, open?.id));

	const stock = !DRAFT_ACTIONS.includes(b.action);
	// What the person tapped shows in the chat, as WhatsApp shows a quick reply.
	if (echo)
		await addMessage(storeId, userId, {
			direction: 'in',
			body: title,
			draftId: stock ? open?.id : b.id
		});

	if (b.action === 'stockno' || b.action === 'stockwait') {
		await reply(who, WORDS[myLang].stockKept, open?.id);
		return showMenu(who, myLang);
	}
	if (isStockAction(b.action)) return applyStock(who, myLang, b.id, b.action, Number(b.arg));
	if (!DRAFT_ACTIONS.includes(b.action)) return onMenuButton(who, myLang, b.action, b.id, open);

	const draft = await getDraft(storeId, b.id);
	const owner = b.action === 'approve' || b.action === 'decline';
	if (!draft || (!owner && draft.createdBy !== userId))
		return void (await reply(who, WORDS[myLang].handled));

	if (owner) {
		if (who.access !== 'owner') return void (await reply(who, WORDS[myLang].notOwner, draft.id));
		const done =
			b.action === 'approve'
				? await approveDraft(storeId, userId, draft.id)
				: await declineDraft(storeId, userId, draft.id);
		if (!done) await reply(who, WORDS[myLang].handled, draft.id);
		return;
	}

	const w = WORDS[lang_(draft)];
	if (!(WA_OPEN as string[]).includes(draft.status))
		return void (await reply(who, w.handled, draft.id));
	const f = draft.fields as WaFields;
	switch (b.action) {
		case 'cancel':
			return cancel(who, draft);
		case 'change':
			if (draft.status !== 'review') return void (await reply(who, w.handled, draft.id));
			return void (await reply(who, w.changeWhat, draft.id));
		case 'publish':
			if (draft.status !== 'review') return void (await reply(who, w.handled, draft.id));
			return confirm(who, draft);
		case 'cat': {
			const cats = await categoryOptions(storeId);
			if (!cats.some((c) => c.id === b.arg)) return void (await reply(who, w.handled, draft.id));
			return saveFields(who, draft, {
				...f,
				categoryId: b.arg,
				newCategory: null,
				categoryChosen: true
			});
		}
		case 'catnew':
			if (!f.categoryGuess) return void (await reply(who, w.handled, draft.id));
			return saveFields(who, draft, {
				...f,
				categoryId: null,
				newCategory: f.categoryGuess,
				categoryChosen: true
			});
		case 'catnone':
			return saveFields(who, draft, {
				...f,
				categoryId: null,
				newCategory: null,
				categoryChosen: true
			});
		case 'newproduct':
			return saveFields(who, draft, { ...f, existing: null, notExisting: true });
		case 'skipphoto':
			return saveFields(who, draft, { ...f, photoSkipped: true });
	}
}

/** Buttons that act on a product draft; the rest are the menu and stock questions. */
const DRAFT_ACTIONS: WaButtonAction[] = [
	'publish',
	'change',
	'cancel',
	'approve',
	'decline',
	'cat',
	'catnew',
	'catnone',
	'newproduct',
	'skipphoto'
];

/** The menu, and the questions of a stock change, one step at a time. */
async function onMenuButton(
	who: WaSender,
	lang: WaLanguage,
	action: WaButtonAction,
	id: string,
	open: WhatsappDraft | null
) {
	const { storeId, userId } = who;
	const w = WORDS[lang];
	if (action === 'menuadd') {
		if (open) return askAgain(who, open);
		return askAgain(who, await startDraft(storeId, userId, lang));
	}
	if (action === 'menustock') {
		const items = await storeItems(storeId);
		if (!items.length) return showMenu(who, lang, 'noProducts');
		return void (await reply(
			who,
			w.stockPick,
			null,
			tag(
				lang,
				items
					.slice(0, 8)
					.map((i) => ({ id: `stockitem:${i.productId}`, title: clipText(i.name, 40) }))
			)
		));
	}
	if (action === 'stockitem') {
		const item = (await storeItems(storeId)).find((i) => i.productId === id);
		if (!item) return void (await reply(who, w.stockNotFound));
		return pickStockVariant(who, lang, item);
	}
	const v = await variantNow(storeId, id);
	if (!v) return void (await reply(who, w.stockNotFound));
	if (!v.trackInventory) return void (await reply(who, w.stockNotTracked(v.label)));
	if (action === 'stockvar') return askStockChange(who, lang, v.label, { id, stock: v.stock });
	const mode: StockAction | null =
		action === 'stockmore'
			? 'stockadd'
			: action === 'stocksold'
				? 'stockless'
				: action === 'stockcount'
					? 'stockset'
					: null;
	if (!mode) return;
	await reply(
		who,
		w.howMany[mode],
		null,
		tag(lang, [{ id: `stockwait:${id}:${WAIT_CODES[mode]}`, title: w.stockNo }])
	);
}

/** The answer to "How many?": the change is made at once. */
async function answerStock(
	who: WaSender,
	variantId: string,
	code: string | null,
	n: number,
	lang: WaLanguage
) {
	const action = waitAction(code);
	if (!action) return;
	if (!Number.isInteger(n) || n > 10_000_000)
		return void (await reply(who, WORDS[lang].typeNumber));
	const had = await claimButton(who.storeId, who.userId, `stockwait:${variantId}:${code}`);
	const myLang = (had && buttonsLanguage(had)) || lang;
	if (!had) return void (await reply(who, WORDS[myLang].handled));
	return applyStock(who, myLang, variantId, action, n);
}

/** One product's sizes or colours to choose from, or straight to "What changed?". */
async function pickStockVariant(who: WaSender, lang: WaLanguage, item: StoreItem) {
	const w = WORDS[lang];
	const tracked = item.variants.filter((v) => v.trackInventory);
	if (!tracked.length) return void (await reply(who, w.stockNotTracked(item.name)));
	if (tracked.length === 1)
		return askStockChange(who, lang, variantLabel(item, tracked[0]!), tracked[0]!);
	await reply(
		who,
		w.stockWhich(item.name),
		null,
		tag(
			lang,
			tracked
				.slice(0, 8)
				.map((v) => ({ id: `stockvar:${v.id}`, title: clipText(`${v.label}: ${v.stock}`, 40) }))
		)
	);
}

async function askStockChange(
	who: WaSender,
	lang: WaLanguage,
	label: string,
	v: { id: string; stock: number }
) {
	const w = WORDS[lang];
	await reply(
		who,
		w.stockWhat(label, v.stock),
		null,
		tag(lang, [
			{ id: `stockmore:${v.id}`, title: w.stockMore },
			{ id: `stocksold:${v.id}`, title: w.stockSold },
			{ id: `stockcount:${v.id}`, title: w.stockCount },
			{ id: `stockno:${v.id}`, title: w.stockNo }
		])
	);
}

/**
 * What the assistant can do, as buttons. Older menus lose their buttons, so
 * only the newest one can be tapped.
 */
async function showMenu(
	who: WaSender,
	lang: WaLanguage,
	say: 'hello' | 'notSure' | 'noProducts' | 'anythingElse' = 'anythingElse'
) {
	const { storeId, userId } = who;
	const w = WORDS[lang];
	const add = `menuadd:${userId}`;
	await dropButton(storeId, userId, add);
	const body =
		say === 'hello'
			? w.hello((await personName(storeId, userId)).split(/[\s@]/)[0] ?? '')
			: say === 'notSure'
				? w.notSure
				: say === 'noProducts'
					? `${w.noProducts}\n\n${w.anythingElse}`
					: w.anythingElse;
	await reply(
		who,
		body,
		null,
		tag(lang, [
			{ id: add, title: w.menuAdd },
			{ id: `menustock:${userId}`, title: w.menuStock }
		])
	);
}

/** The first time someone opens the chat, the assistant says hello and shows what it can do. */
export async function greet(who: WaSender) {
	if (!CAN_USE.includes(who.access)) return;
	if (await chatIsEmpty(who.storeId, who.userId)) await showMenu(who, 'en', 'hello');
}

/** A stock button: change the stock, and close a draft that was this product. */
async function applyStock(
	who: WaSender,
	lang: WaLanguage,
	variantId: string,
	action: StockAction,
	qty: number
) {
	const { storeId, userId } = who;
	const w = WORDS[lang];
	const done = await changeStock(storeId, userId, variantId, action, qty);
	const open = await openDraft(storeId, userId);
	if (!done) {
		const v = await variantNow(storeId, variantId);
		const why = v && !v.trackInventory ? w.stockNotTracked(v.label) : w.stockFailed;
		return void (await reply(who, why, open?.id));
	}
	// The product being added turned out to be this one: nothing more to add.
	if (open && (open.fields as WaFields).existing?.productId === done.productId) {
		const closed = await claimDraft(storeId, open.id, open.status, 'cancelled');
		if (closed) {
			await clearButtons(storeId, open.id);
			await dropPhotos(storeId, closed);
		}
	}
	await reply(who, w.stockDone(done.label, done.stock));
	await showMenu(who, lang);
}

/** Saves the draft's details and asks for what is still missing, or shows the preview. */
async function saveFields(
	who: WaSender,
	draft: WhatsappDraft,
	fields: WaFields,
	language?: WaLanguage
) {
	const status = missingFields(fields).length ? 'asking' : 'review';
	const lang = language ?? lang_(draft);
	await updateDraft(who.storeId, draft.id, { fields, language: lang, status });
	const updated = { ...draft, fields, language: lang, status };
	if (status === 'review') return showPreview(who, updated);
	return askAgain(who, updated);
}

// ---------------------------------------------------------------------------
// Reading a message with the AI
// ---------------------------------------------------------------------------

async function understand(
	who: WaSender,
	draft: WhatsappDraft | null,
	lang: WaLanguage,
	input: { text: string; audio: GeminiImage | null; messageId: string }
) {
	const { storeId } = who;
	const w = WORDS[lang];
	if (!geminiReady()) return void (await reply(who, w.noAi, draft?.id));
	const took = await takeChat(storeId);
	if (!took) return void (await reply(who, w.limit, draft?.id));

	const fields = (draft?.fields as WaFields | undefined) ?? emptyFields();
	const [cats, inUse, includesGst, photos, items] = await Promise.all([
		categoryOptions(storeId),
		hsnInUse(storeId),
		pricesIncludeGst(storeId),
		aiPhotos(draft),
		storeItems(storeId)
	]);
	const categoryName = cats.find((c) => c.id === fields.categoryId)?.name ?? fields.newCategory;
	const hsn = hsnChoices(`${categoryName ?? ''} ${fields.name ?? ''} ${input.text}`, inUse.rates);

	let answer;
	try {
		answer = await readMessage({
			text: input.text,
			audio: input.audio,
			photos,
			fields,
			categoryName,
			categories: cats.map((c) => c.name),
			hsn,
			products: itemsForAi(items),
			asked: draft && !fields.existing ? (missingFields(fields)[0] ?? null) : null
		});
	} catch (err) {
		await returnChat(storeId, took.month);
		console.warn(`[whatsapp] Store ${storeId}: AI did not answer:`, (err as Error).message);
		const keyProblem = err instanceof GeminiError && err.kind === 'key';
		return void (await reply(who, keyProblem ? w.noAi : w.busy, draft?.id));
	}
	await addTokens(storeId, took.month, answer.inputTokens, answer.outputTokens);
	if (!answer.ok) {
		await returnChat(storeId, took.month);
		return void (await reply(who, w.busy, draft?.id));
	}

	let r = answer.reading;
	// "0902" or "5" says nothing about the language: keep the one in use.
	const worded = !!input.audio || /\p{L}/u.test(input.text);
	const now = (worded && r.language) || lang;
	if (input.audio && r.heard) await setMessage(storeId, input.messageId, { body: r.heard });

	if (draft && r.intent === 'cancel') return cancel(who, draft);
	// While a question is open, "change" is an answer; it only means change at the preview.
	if (draft?.status === 'asking' && r.intent === 'change') r = { ...r, intent: 'product' };
	if (draft && r.intent === 'change')
		return void (await reply(who, WORDS[now].changeWhat, draft.id));
	if (draft?.status === 'review' && r.intent === 'yes') return confirm(who, draft);
	// Photos then "5 packets" of a product already in the store: offer to add
	// them to it (or make a new product), not a bare stock change.
	if (r.intent === 'stock' && r.existing && draft && !fields.name && !fields.existing)
		r = { ...r, intent: 'product', stock: r.stockQty };
	if (r.intent === 'stock')
		return handleStock(who, draft, now, r, input.audio ? r.heard : input.text, items);
	if (draft && fields.name && r.intent === 'other_product')
		return void (await reply(who, WORDS[now].finishFirst(fields.name), draft.id));
	if (
		r.intent === 'other' ||
		r.intent === 'cancel' ||
		r.intent === 'change' ||
		(!r.name && !draft)
	) {
		if (draft) return askAgain(who, { ...draft, language: now });
		return showMenu(who, now, 'notSure');
	}

	const d = draft ?? (await startDraft(storeId, who.userId, now));
	if (!draft) await setMessage(storeId, input.messageId, { draftId: d.id });
	const words = await draftWords(storeId, d.id);
	const next = mergeReading(d.fields as WaFields, r, {
		words,
		categories: cats,
		hsnChoices: [...hsn.map((h) => h.code), ...Object.keys(inUse.rates)],
		storeRates: inUse.rates,
		includesGst
	});

	// Already in the store: offer to add to its stock instead of a second copy.
	const item = r.existing ? items.find((i) => i.ref === r.existing) : undefined;
	if (item && r.intent === 'product' && !next.existing && !next.notExisting)
		next.existing = {
			productId: item.productId,
			name: item.name,
			variantId: pickVariant(item, r.variant)?.id ?? null
		};
	else if (next.existing && !next.existing.variantId && r.variant) {
		const same = items.find((i) => i.productId === next.existing!.productId);
		const v = same ? pickVariant(same, r.variant) : null;
		if (v) next.existing = { ...next.existing, variantId: v.id };
	}
	return saveFields(who, d, next, now);
}

const variantLabel = (item: StoreItem, v: StoreVariant) =>
	v.label ? `${item.name} · ${v.label}` : item.name;

/**
 * "Cotton saree stock 20", "5 more came", "2 sold": the stock of a product
 * already in the store. Nothing changes until the merchant taps a button.
 */
async function handleStock(
	who: WaSender,
	draft: WhatsappDraft | null,
	lang: WaLanguage,
	r: WaReading,
	words: string,
	items: StoreItem[]
) {
	const w = WORDS[lang];
	const did = draft?.id;
	const item = items.find((i) => i.ref === r.existing);
	if (!item) return void (await reply(who, w.stockNotFound, did));
	const tracked = item.variants.filter((v) => v.trackInventory);
	const v = pickVariant(item, r.variant);
	if (!tracked.length || (v && !v.trackInventory))
		return void (await reply(who, w.stockNotTracked(v ? variantLabel(item, v) : item.name), did));

	const qty = readAmount(r.stockQty);
	if (
		qty === null ||
		!Number.isInteger(qty) ||
		qty < 0 ||
		qty > 10_000_000 ||
		!saidNumber(words, qty)
	) {
		// No number yet: ask what changed, one question at a time.
		if (v) return askStockChange(who, lang, variantLabel(item, v), v);
		return pickStockVariant(who, lang, item);
	}

	const modes: StockAction[] =
		r.stockMode === 'add'
			? ['stockadd']
			: r.stockMode === 'remove'
				? ['stockless']
				: r.stockMode === 'set'
					? ['stockset']
					: ['stockadd', 'stockset'];
	const button = (x: StoreVariant, m: StockAction, prefix = ''): WaButton => {
		const to = stockAfter(m, x.stock, qty);
		const title =
			m === 'stockadd'
				? w.stockAdd(qty, to)
				: m === 'stockless'
					? w.stockLess(qty, to)
					: w.stockSet(qty);
		return { id: `${m}:${x.id}:${qty}`, title: `${prefix}${title}` };
	};

	if (v) {
		const ask = modes.length > 1 ? `\n\n${w.stockAddOrSet}` : '';
		return void (await reply(
			who,
			`${w.stockNow(variantLabel(item, v), v.stock)}${ask}`,
			did,
			tag(lang, [...modes.map((m) => button(v, m)), { id: `stockno:${v.id}`, title: w.stockNo }])
		));
	}
	// Several sizes or colours and none named: one button for each.
	const shown = tracked.slice(0, modes.length > 1 ? 4 : 8);
	const list = tracked.map((x) => `${x.label}: ${x.stock}`).join('\n');
	await reply(
		who,
		`${w.stockWhich(item.name)}\n${list}`,
		did,
		tag(lang, [
			...shown.flatMap((x) => modes.map((m) => button(x, m, `${x.label}: `))),
			{ id: `stockno:${shown[0]!.id}`, title: w.stockNo }
		])
	);
}

/** HSN codes for this kind of product, plus the ones the store already uses. */
function hsnChoices(text: string, storeRates: Record<string, number>) {
	const items = hsnItemsFor(text, 6);
	for (const code of Object.keys(storeRates).slice(0, 10))
		if (!items.some((i) => i.code === code))
			items.push({ code, item: hsnItemName(code) ?? 'already used in this store' });
	return items;
}

async function aiPhotos(draft: WhatsappDraft | null): Promise<GeminiImage[]> {
	const out: GeminiImage[] = [];
	let total = 0;
	for (const p of draft?.photos.slice(0, WA_PHOTOS_TO_AI) ?? []) {
		if (p.size > AI_PHOTO_BYTES || total + p.size > AI_PHOTOS_TOTAL) continue;
		const bytes = await readObject(p.key, AI_PHOTO_BYTES).catch(() => null);
		if (!bytes) continue;
		total += bytes.byteLength;
		out.push({ mimeType: p.contentType, data: Buffer.from(bytes).toString('base64') });
	}
	return out;
}

async function pricesIncludeGst(storeId: string) {
	const [row] = await db
		.select({ v: storeProfiles.pricesIncludeGst })
		.from(storeProfiles)
		.where(eq(storeProfiles.storeId, storeId))
		.limit(1);
	return row?.v ?? true;
}

const lang_ = (d: WhatsappDraft): WaLanguage => (isWaLanguage(d.language) ? d.language : 'en');

// ---------------------------------------------------------------------------
// Replies
// ---------------------------------------------------------------------------

/** What is still missing, or the preview when nothing is. */
async function askAgain(who: WaSender, draft: WhatsappDraft, before = '') {
	const lead = before ? `${before}\n\n` : '';
	const lang = lang_(draft);
	const w = WORDS[lang];
	const f = draft.fields as WaFields;
	const missing = missingFields(f);
	if (!missing.length) return showPreview(who, draft);
	await clearButtons(who.storeId, draft.id);

	if (f.existing) {
		const item = await existingItem(who, draft);
		if (!item) return;
		const v = item.variants.find((x) => x.id === f.existing!.variantId);
		const stock = (v ? [v] : item.variants.filter((x) => x.trackInventory)).reduce(
			(n, x) => n + x.stock,
			0
		);
		return void (await reply(
			who,
			`${lead}${w.existsAsk(item.name, stock)}`,
			draft.id,
			tag(lang, [
				{ id: `newproduct:${draft.id}`, title: w.newProduct },
				{ id: `cancel:${draft.id}`, title: w.buttons.cancel }
			])
		));
	}
	// A photo first, unless the merchant has none or has already started.
	if (!draft.photos.length && !f.photoSkipped && !f.name)
		return void (await reply(
			who,
			`${lead}${w.askPhoto}`,
			draft.id,
			tag(lang, [
				{ id: `skipphoto:${draft.id}`, title: w.skipPhoto },
				{ id: `cancel:${draft.id}`, title: w.buttons.cancel }
			])
		));

	// One question at a time: name, price, stock, category, then tax.
	const asked = [missing[0]!];
	let body = `${lead}${askText(lang, asked)}`;
	if (asked.includes('hsn')) {
		const cats = f.categoryId ? await categoryOptions(who.storeId) : [];
		const cat = cats.find((c) => c.id === f.categoryId)?.name ?? f.newCategory ?? '';
		const maybe = hsnItemsFor(`${cat} ${f.name ?? ''}`, 3);
		if (maybe.length)
			body += `\n\n${w.maybe}\n${maybe.map((m) => `${m.code} – ${m.item}`).join('\n')}`;
	}
	const buttons = asked.includes('category')
		? tag(lang, await categoryButtons(who, draft))
		: undefined;
	await reply(who, body, draft.id, buttons);
}

/** The store's categories (the AI's idea first), a new one it suggests, or none. */
async function categoryButtons(who: WaSender, draft: WhatsappDraft): Promise<WaButton[]> {
	const w = WORDS[lang_(draft)];
	const f = draft.fields as WaFields;
	const key = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
	const cats = await categoryOptions(who.storeId);
	const guess = f.categoryGuess?.trim() || null;
	const hit = guess ? cats.find((c) => key(c.name) === key(guess)) : undefined;
	const list = hit ? [hit, ...cats.filter((c) => c.id !== hit.id)] : cats;
	return [
		...(guess && !hit
			? [{ id: `catnew:${draft.id}`, title: clipText(w.newCategoryButton(guess), 40) }]
			: []),
		...list
			.slice(0, 8)
			.map((c) => ({ id: `cat:${draft.id}:${c.id}`, title: clipText(c.name, 40) })),
		{ id: `catnone:${draft.id}`, title: w.noCategory }
	];
}

/**
 * The store product a draft turned out to be. When it has since been deleted
 * or archived, the draft goes on as a new product and the next question is asked.
 */
async function existingItem(who: WaSender, draft: WhatsappDraft) {
	const f = draft.fields as WaFields;
	const item = (await storeItems(who.storeId)).find((i) => i.productId === f.existing?.productId);
	if (item) return item;
	await saveFields(who, draft, { ...f, existing: null, notExisting: true });
	return null;
}

/** "Already in your store": add to its stock, set it, or it is a new product after all. */
async function showExistingOffer(who: WaSender, draft: WhatsappDraft) {
	const lang = lang_(draft);
	const w = WORDS[lang];
	const f = draft.fields as WaFields;
	const item = await existingItem(who, draft);
	if (!item) return;
	const qty = f.stock ?? 0;
	const after = (x: StoreVariant, m: StockAction) => stockAfter(m, x.stock, qty);
	const other = tag(lang, [
		{ id: `newproduct:${draft.id}`, title: w.newProduct },
		{ id: `cancel:${draft.id}`, title: w.buttons.cancel }
	]);
	const v = item.variants.find((x) => x.id === f.existing!.variantId);
	if (v && !v.trackInventory)
		return void (await reply(who, w.stockNotTracked(variantLabel(item, v)), draft.id, other));
	if (v)
		return void (await reply(who, w.existsOffer(variantLabel(item, v), v.stock), draft.id, [
			...tag(lang, [
				{ id: `stockadd:${v.id}:${qty}`, title: w.stockAdd(qty, after(v, 'stockadd')) },
				{ id: `stockset:${v.id}:${qty}`, title: w.stockSet(qty) }
			]),
			...other
		]));
	const tracked = item.variants.filter((x) => x.trackInventory);
	if (!tracked.length)
		return void (await reply(who, w.stockNotTracked(item.name), draft.id, other));
	const list = tracked.map((x) => `${x.label}: ${x.stock}`).join('\n');
	await reply(who, `${w.existsWhich(item.name)}\n${list}`, draft.id, [
		...tracked.slice(0, 8).map((x) => ({
			lang,
			id: `stockadd:${x.id}:${qty}`,
			title: `${x.label}: ${w.stockAdd(qty, after(x, 'stockadd'))}`
		})),
		...other
	]);
}

async function preview(storeId: string, draft: WhatsappDraft, lang: WaLanguage, photoLine = true) {
	const f = draft.fields as WaFields;
	const cats = f.categoryId ? await categoryOptions(storeId) : [];
	const category = cats.find((c) => c.id === f.categoryId)?.name ?? f.newCategory;
	return previewText(
		lang,
		f,
		category,
		photoLine ? draft.photos.length : null,
		f.hsn ? hsnItemName(f.hsn) : null
	);
}

async function showPreview(who: WaSender, draft: WhatsappDraft) {
	const lang = lang_(draft);
	const w = WORDS[lang];
	await clearButtons(who.storeId, draft.id);
	if ((draft.fields as WaFields).existing) return showExistingOffer(who, draft);
	await reply(
		who,
		`${w.preview}\n\n${await preview(who.storeId, draft, lang)}\n\n${w.choose}`,
		draft.id,
		tag(lang, [
			{ id: `publish:${draft.id}`, title: w.buttons.publish },
			{ id: `change:${draft.id}`, title: w.buttons.change },
			{ id: `cancel:${draft.id}`, title: w.buttons.cancel }
		])
	);
}

async function cancel(who: WaSender, draft: WhatsappDraft) {
	const w = WORDS[lang_(draft)];
	const done = await claimDraft(who.storeId, draft.id, draft.status, 'cancelled');
	if (!done) return void (await reply(who, w.handled, draft.id));
	await clearButtons(who.storeId, draft.id);
	await dropPhotos(who.storeId, done);
	await reply(who, w.cancelled((draft.fields as WaFields).name ?? ''), draft.id);
	await showMenu(who, lang_(draft));
}

/** The sender said yes: live for the owner, waiting for the owner for staff. */
async function confirm(who: WaSender, draft: WhatsappDraft) {
	const { storeId } = who;
	const lang = lang_(draft);
	const w = WORDS[lang];
	// A product already in the store is never saved twice: its offer asks again.
	if ((draft.fields as WaFields).existing) return showPreview(who, draft);
	const isOwner = who.access === 'owner';
	const claimed = await claimDraft(storeId, draft.id, 'review', isOwner ? 'published' : 'owner');
	if (!claimed) return void (await reply(who, w.handled, draft.id));
	await clearButtons(storeId, draft.id);

	const saved = await saveDraftAsProduct(
		storeId,
		who.userId,
		claimed,
		isOwner ? 'active' : 'draft'
	);
	if (!saved.ok) {
		await updateDraft(storeId, draft.id, { status: 'review' });
		await reply(who, w.failed, draft.id);
		return showPreview(who, draft);
	}
	const fields: WaFields = {
		...(draft.fields as WaFields),
		categoryId: saved.categoryId,
		newCategory: null,
		categoryMade: saved.categoryMade
	};
	await updateDraft(storeId, draft.id, { productId: saved.productId, photos: [], fields });
	const name = (draft.fields as WaFields).name!;
	const lost = saved.photosFailed ? `\n\n${w.photosLost}` : '';

	if (isOwner) {
		await reply(who, `${w.live(name)}${lost}`, draft.id);
		return showMenu(who, lang);
	}

	const owner = await storeOwner(storeId);
	await reply(who, `${w.sentToOwner(name, owner?.name || 'the owner')}${lost}`, draft.id);
	await showMenu(who, lang);
	if (!owner) return;
	const ownerLang = await lastLanguage(storeId, owner.id);
	const ow = WORDS[ownerLang];
	const photo = await mainImageKey(storeId, saved.productId);
	if (photo)
		await addMessage(storeId, owner.id, {
			direction: 'out',
			kind: 'image',
			body: '',
			mediaKey: photo,
			draftId: draft.id
		});
	await addMessage(storeId, owner.id, {
		direction: 'out',
		body: `${ow.ownerAsk(await personName(storeId, who.userId))}\n\n${await preview(storeId, { ...draft, fields }, ownerLang, false)}`,
		draftId: draft.id,
		buttons: [
			{ id: `approve:${draft.id}`, title: ow.buttons.approve, lang: ownerLang },
			{ id: `decline:${draft.id}`, title: ow.buttons.decline, lang: ownerLang }
		]
	});
}

// ---------------------------------------------------------------------------
// The owner's approval, from the chat or the product page
// ---------------------------------------------------------------------------

export async function approveDraft(storeId: string, ownerId: string, draftId: string) {
	const d = await claimDraft(storeId, draftId, 'owner', 'published');
	if (!d) return null;
	const product = d.productId ? ((await getProduct(storeId, d.productId))?.product ?? null) : null;
	if (!product) {
		await updateDraft(storeId, d.id, { status: 'declined' });
		await clearButtons(storeId, d.id);
		return null;
	}
	await setProductStatus(storeId, ownerId, product.id, 'active');
	await clearButtons(storeId, d.id);
	await addMessage(storeId, d.createdBy, {
		direction: 'out',
		body: WORDS[lang_(d)].approved(product.name),
		draftId: d.id
	});
	await addMessage(storeId, ownerId, {
		direction: 'out',
		body: WORDS[await lastLanguage(storeId, ownerId)].ownerApproved(product.name),
		draftId: d.id
	});
	await audit({
		storeId,
		actorType: 'merchant',
		actorId: ownerId,
		action: 'whatsapp.product_approved',
		metadata: { productId: product.id, name: product.name }
	});
	return { productId: product.id, name: product.name };
}

export async function declineDraft(storeId: string, ownerId: string, draftId: string) {
	const d = await claimDraft(storeId, draftId, 'owner', 'declined');
	if (!d) return null;
	const product = d.productId ? ((await getProduct(storeId, d.productId))?.product ?? null) : null;
	const name = product?.name ?? (d.fields as WaFields).name ?? '';
	await clearButtons(storeId, d.id);
	await forgetPhotos(storeId, d.id);
	if (product) await deleteProduct(storeId, ownerId, product.id);
	await dropMadeCategory(storeId, ownerId, d.fields as WaFields);
	await addMessage(storeId, d.createdBy, {
		direction: 'out',
		body: WORDS[lang_(d)].declined(name),
		draftId: d.id
	});
	await addMessage(storeId, ownerId, {
		direction: 'out',
		body: WORDS[await lastLanguage(storeId, ownerId)].ownerDeclined(name),
		draftId: d.id
	});
	await audit({
		storeId,
		actorType: 'merchant',
		actorId: ownerId,
		action: 'whatsapp.product_declined',
		metadata: { name }
	});
	return { name };
}
