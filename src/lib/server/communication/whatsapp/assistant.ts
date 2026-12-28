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
	type WaMissing,
	type WaReading
} from '$lib/commerce/whatsapp';
import { readMessage } from './ai';
import {
	addMessage,
	claimButton,
	claimDraft,
	clearButtons,
	draftWords,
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

const reply = (who: WaSender, body: string, draftId?: string | null, buttons?: WaButton[]) =>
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
	const f = draft.fields as WaFields;
	if (draft.status === 'review') return showPreview(who, now);
	if (draft.status === 'asking') {
		await reply(who, w.photosSoFar(photos.length), draft.id);
		return askAgain(who, now);
	}
	await reply(
		who,
		photos.length === 1 && !f.name ? w.photoFirst : w.photosSoFar(photos.length),
		draft.id
	);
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

	// A number is an answer when a price or a stock count was asked for.
	const answer = /^\d+$/.test(text) && !!draft && wantsNumber(draft);
	if (!answer) {
		// "1", "yes" or "cancel" mean a button on the last message that has them.
		const last = await latestButtons(who.storeId, who.userId);
		const picked = last ? pickButton(text, last.buttons) : null;
		if (picked) return onButton(who, picked.id, false);

		const cmd = command(text);
		if (cmd && draft) {
			if (cmd === 'cancel') return cancel(who, draft);
			if (cmd === 'change') return void (await reply(who, WORDS[lang].changeWhat, draft.id));
			if (draft.status === 'review') return confirm(who, draft);
			return askAgain(who, draft);
		}
		if (cmd) return void (await reply(who, WORDS[lang].unclear));
	}
	return understand(who, draft, lang, { text, audio: null, messageId });
}

const NUMBER_ASKS: WaMissing[] = ['name', 'price', 'stock'];

/** The draft is waiting for a price or a stock count. */
function wantsNumber(draft: WhatsappDraft) {
	const missing = missingFields(draft.fields as WaFields);
	return missing.includes('price') || missing.includes('stock');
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

	const stock = isStockAction(b.action) || b.action === 'stockno';
	// What the person tapped shows in the chat, as WhatsApp shows a quick reply.
	if (echo)
		await addMessage(storeId, userId, {
			direction: 'in',
			body: title,
			draftId: stock ? open?.id : b.id
		});

	if (b.action === 'stockno') return void (await reply(who, WORDS[myLang].stockKept, open?.id));
	if (isStockAction(b.action)) return applyStock(who, myLang, b.id, b.action, Number(b.arg));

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
	}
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
			products: itemsForAi(items)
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
		return void (await reply(who, WORDS[now].unclear));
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
		const now = (v ? [v] : tracked).map((x) => w.stockNow(variantLabel(item, x), x.stock));
		return void (await reply(who, `${now.join('\n')}\n\n${w.stockHow}`, did));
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
		return void (await reply(who, `${w.stockNow(variantLabel(item, v), v.stock)}${ask}`, did, [
			...modes.map((m) => button(v, m)),
			{ id: `stockno:${v.id}`, title: w.stockNo }
		]));
	}
	// Several sizes or colours and none named: one button for each.
	const shown = tracked.slice(0, modes.length > 1 ? 4 : 8);
	const list = tracked.map((x) => `${x.label}: ${x.stock}`).join('\n');
	await reply(who, `${w.stockWhich(item.name)}\n${list}`, did, [
		...shown.flatMap((x) => modes.map((m) => button(x, m, `${x.label}: `))),
		{ id: `stockno:${shown[0]!.id}`, title: w.stockNo }
	]);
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
async function askAgain(who: WaSender, draft: WhatsappDraft) {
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
		return void (await reply(who, w.existsAsk(item.name, stock), draft.id, [
			{ id: `newproduct:${draft.id}`, title: w.newProduct },
			{ id: `cancel:${draft.id}`, title: w.buttons.cancel }
		]));
	}
	if (!f.name && !draft.photos.length) return void (await reply(who, w.unclear, draft.id));

	// One step at a time: name, price and stock; then the category; then tax.
	const first = missing.filter((m) => NUMBER_ASKS.includes(m));
	const asked = first.length
		? first
		: missing.includes('category')
			? ['category' as const]
			: missing;
	let body = askText(lang, asked);
	if (asked.includes('hsn')) {
		const cats = f.categoryId ? await categoryOptions(who.storeId) : [];
		const cat = cats.find((c) => c.id === f.categoryId)?.name ?? f.newCategory ?? '';
		const maybe = hsnItemsFor(`${cat} ${f.name ?? ''}`, 3);
		if (maybe.length)
			body += `\n\n${w.maybe}\n${maybe.map((m) => `${m.code} – ${m.item}`).join('\n')}`;
	}
	const buttons = asked.includes('category') ? await categoryButtons(who, draft) : undefined;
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
	const w = WORDS[lang_(draft)];
	const f = draft.fields as WaFields;
	const item = await existingItem(who, draft);
	if (!item) return;
	const qty = f.stock ?? 0;
	const after = (x: StoreVariant, m: StockAction) => stockAfter(m, x.stock, qty);
	const other = [
		{ id: `newproduct:${draft.id}`, title: w.newProduct },
		{ id: `cancel:${draft.id}`, title: w.buttons.cancel }
	];
	const v = item.variants.find((x) => x.id === f.existing!.variantId);
	if (v && !v.trackInventory)
		return void (await reply(who, w.stockNotTracked(variantLabel(item, v)), draft.id, other));
	if (v)
		return void (await reply(who, w.existsOffer(variantLabel(item, v), v.stock), draft.id, [
			{ id: `stockadd:${v.id}:${qty}`, title: w.stockAdd(qty, after(v, 'stockadd')) },
			{ id: `stockset:${v.id}:${qty}`, title: w.stockSet(qty) },
			...other
		]));
	const tracked = item.variants.filter((x) => x.trackInventory);
	if (!tracked.length)
		return void (await reply(who, w.stockNotTracked(item.name), draft.id, other));
	const list = tracked.map((x) => `${x.label}: ${x.stock}`).join('\n');
	await reply(who, `${w.existsWhich(item.name)}\n${list}`, draft.id, [
		...tracked.slice(0, 8).map((x) => ({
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
		[
			{ id: `publish:${draft.id}`, title: w.buttons.publish },
			{ id: `change:${draft.id}`, title: w.buttons.change },
			{ id: `cancel:${draft.id}`, title: w.buttons.cancel }
		]
	);
}

async function cancel(who: WaSender, draft: WhatsappDraft) {
	const w = WORDS[lang_(draft)];
	const done = await claimDraft(who.storeId, draft.id, draft.status, 'cancelled');
	if (!done) return void (await reply(who, w.handled, draft.id));
	await clearButtons(who.storeId, draft.id);
	await dropPhotos(who.storeId, done);
	await reply(who, w.cancelled((draft.fields as WaFields).name ?? ''), draft.id);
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

	if (isOwner) return void (await reply(who, `${w.live(name)}${lost}`, draft.id));

	const owner = await storeOwner(storeId);
	await reply(who, `${w.sentToOwner(name, owner?.name || 'the owner')}${lost}`, draft.id);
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
			{ id: `approve:${draft.id}`, title: ow.buttons.approve },
			{ id: `decline:${draft.id}`, title: ow.buttons.decline }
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
