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
	command,
	emptyFields,
	isWaLanguage,
	mergeReading,
	missingFields,
	previewText,
	readButton,
	scriptLanguage,
	wavSeconds,
	WA_AUDIO_MAX_BYTES,
	WA_AUDIO_MAX_SECONDS,
	WA_PHOTOS_TO_AI,
	WA_TEXT_MAX,
	WORDS,
	type WaButton,
	type WaFields,
	type WaLanguage
} from '$lib/commerce/whatsapp';
import { readMessage } from './ai';
import {
	addMessage,
	claimDraft,
	clearButtons,
	draftWords,
	forgetPhotos,
	getDraft,
	lastLanguage,
	openDraft,
	personName,
	setMessage,
	startDraft,
	storeOwner,
	updateDraft
} from './chat';
import { dropMadeCategory, dropPhotos, saveDraftAsProduct } from './publish';

export type WaSender = { storeId: string; userId: string; access: MerchantAccess };

export type WaIncoming =
	| { type: 'text'; text: string }
	| { type: 'image'; bytes: Uint8Array<ArrayBuffer> }
	| { type: 'audio'; bytes: Uint8Array<ArrayBuffer> }
	| { type: 'button'; id: string };

/** Photos sent to the AI with a message: enough to see the product, well under Google's limit. */
const AI_PHOTO_BYTES = 3_500_000;
const AI_PHOTOS_TOTAL = 8_000_000;

export async function receive(who: WaSender, msg: WaIncoming): Promise<void> {
	if (who.access === 'support') return;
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
	if (draft.status === 'asking')
		return void (await reply(
			who,
			`${w.photosSoFar(photos.length)}\n\n${askText(lang, missingFields(f))}`,
			draft.id
		));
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

	const cmd = command(text);
	if (cmd && draft) {
		if (cmd === 'cancel') return cancel(who, draft);
		if (cmd === 'change') return void (await reply(who, WORDS[lang].changeWhat, draft.id));
		if (draft.status === 'review') return confirm(who, draft);
		return askAgain(who, draft);
	}
	if (cmd) return void (await reply(who, WORDS[lang].unclear));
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

async function onButton(who: WaSender, id: string) {
	const b = readButton(id);
	if (!b) return;
	const draft = await getDraft(who.storeId, b.draftId);
	const lang = draft ? lang_(draft) : await lastLanguage(who.storeId, who.userId);
	const w = WORDS[lang];
	const owner = b.action === 'approve' || b.action === 'decline';
	if (!draft || (!owner && draft.createdBy !== who.userId))
		return void (await reply(who, w.handled));

	// What the person tapped shows in the chat, as WhatsApp shows a quick reply.
	const myLang = owner ? await lastLanguage(who.storeId, who.userId) : lang;
	await addMessage(who.storeId, who.userId, {
		direction: 'in',
		body: WORDS[myLang].buttons[b.action],
		draftId: draft.id
	});

	if (owner) {
		if (who.access !== 'owner') return void (await reply(who, WORDS[myLang].notOwner, draft.id));
		const done =
			b.action === 'approve'
				? await approveDraft(who.storeId, who.userId, draft.id)
				: await declineDraft(who.storeId, who.userId, draft.id);
		if (!done) await reply(who, WORDS[myLang].handled, draft.id);
		return;
	}
	if (b.action === 'cancel') return cancel(who, draft);
	if (b.action === 'change') {
		if (draft.status !== 'review') return void (await reply(who, w.handled, draft.id));
		return void (await reply(who, w.changeWhat, draft.id));
	}
	if (draft.status !== 'review') return void (await reply(who, w.handled, draft.id));
	return confirm(who, draft);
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
	const [cats, inUse, includesGst, photos] = await Promise.all([
		categoryOptions(storeId),
		hsnInUse(storeId),
		pricesIncludeGst(storeId),
		aiPhotos(draft)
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
			hsn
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

	const r = answer.reading;
	// "0902" or "5" says nothing about the language: keep the one in use.
	const worded = !!input.audio || /\p{L}/u.test(input.text);
	const now = (worded && r.language) || lang;
	if (input.audio && r.heard) await setMessage(storeId, input.messageId, { body: r.heard });

	if (draft && r.intent === 'cancel') return cancel(who, draft);
	if (draft && r.intent === 'change')
		return void (await reply(who, WORDS[now].changeWhat, draft.id));
	if (draft?.status === 'review' && r.intent === 'yes') return confirm(who, draft);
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
	const missing = missingFields(next);
	const status = missing.length ? 'asking' : 'review';
	await updateDraft(storeId, d.id, { fields: next, language: now, status });
	const updated = { ...d, fields: next, language: now, status };
	if (status === 'review') return showPreview(who, updated);
	return askAgain(who, updated);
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
	const f = draft.fields as WaFields;
	const missing = missingFields(f);
	if (!missing.length) return showPreview(who, draft);
	if (!f.name && !draft.photos.length)
		return void (await reply(who, WORDS[lang].unclear, draft.id));
	let body = askText(lang, missing);
	if (missing.includes('hsn')) {
		const cats = f.categoryId ? await categoryOptions(who.storeId) : [];
		const cat = cats.find((c) => c.id === f.categoryId)?.name ?? f.newCategory ?? '';
		const maybe = hsnItemsFor(`${cat} ${f.name ?? ''}`, 3);
		if (maybe.length)
			body += `\n\n${WORDS[lang].maybe}\n${maybe.map((m) => `${m.code} – ${m.item}`).join('\n')}`;
	}
	await reply(who, body, draft.id);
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
