/**
 * The WhatsApp chat and product drafts, read and written per store and per
 * person. Every query is filtered by the store id from locals.store.
 */
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { merchantUsers } from '$lib/server/db/schema';
import {
	products,
	whatsappDrafts,
	whatsappMessages,
	type WhatsappDraft
} from '$lib/server/db/schema-store';
import { publicUrl } from '$lib/server/storage/objects';
import {
	emptyFields,
	isWaLanguage,
	WA_OPEN,
	type WaButton,
	type WaLanguage
} from '$lib/commerce/whatsapp';

export type ChatLine = {
	id: string;
	direction: 'in' | 'out';
	kind: 'text' | 'image' | 'audio';
	body: string;
	url: string | null;
	durationSec: number | null;
	buttons: WaButton[];
	at: string;
};

/** The latest messages of one person's chat, oldest first. */
export async function chatLines(storeId: string, userId: string, limit = 150): Promise<ChatLine[]> {
	const rows = await db
		.select()
		.from(whatsappMessages)
		.where(and(eq(whatsappMessages.storeId, storeId), eq(whatsappMessages.merchantUserId, userId)))
		.orderBy(desc(whatsappMessages.createdAt), desc(whatsappMessages.id))
		.limit(limit);
	return rows.reverse().map((m) => ({
		id: m.id,
		direction: m.direction === 'in' ? 'in' : 'out',
		kind: m.kind === 'image' || m.kind === 'audio' ? m.kind : 'text',
		body: m.body,
		url: m.mediaKey ? publicUrl(m.mediaKey) : null,
		durationSec: m.durationSec,
		buttons: m.buttons,
		at: m.createdAt.toISOString()
	}));
}

export type NewMessage = {
	direction: 'in' | 'out';
	kind?: 'text' | 'image' | 'audio';
	body: string;
	mediaKey?: string | null;
	durationSec?: number | null;
	draftId?: string | null;
	buttons?: WaButton[];
};

export async function addMessage(storeId: string, userId: string, m: NewMessage) {
	const [row] = await db
		.insert(whatsappMessages)
		.values({
			storeId,
			merchantUserId: userId,
			direction: m.direction,
			kind: m.kind ?? 'text',
			body: m.body,
			mediaKey: m.mediaKey ?? null,
			durationSec: m.durationSec ?? null,
			draftId: m.draftId ?? null,
			buttons: m.buttons ?? []
		})
		.returning({ id: whatsappMessages.id });
	return row!.id;
}

export async function setMessage(
	storeId: string,
	id: string,
	set: { body?: string; draftId?: string }
) {
	await db
		.update(whatsappMessages)
		.set(set)
		.where(and(eq(whatsappMessages.storeId, storeId), eq(whatsappMessages.id, id)));
}

/** A draft's photos are gone (its product was deleted): the chat stops showing them. */
export async function forgetPhotos(storeId: string, draftId: string) {
	await db
		.update(whatsappMessages)
		.set({ mediaKey: null })
		.where(
			and(
				eq(whatsappMessages.storeId, storeId),
				eq(whatsappMessages.draftId, draftId),
				eq(whatsappMessages.kind, 'image')
			)
		);
}

/** Buttons on a draft's earlier messages stop working once it is settled. */
export async function clearButtons(storeId: string, draftId: string) {
	await db
		.update(whatsappMessages)
		.set({ buttons: [] })
		.where(
			and(
				eq(whatsappMessages.storeId, storeId),
				eq(whatsappMessages.draftId, draftId),
				sql`jsonb_array_length(${whatsappMessages.buttons}) > 0`
			)
		);
}

/** Photos in the chat now live elsewhere (the product) or are gone (null). */
export async function movePhotos(storeId: string, moves: { from: string; to: string | null }[]) {
	for (const m of moves) {
		await db
			.update(whatsappMessages)
			.set({ mediaKey: m.to })
			.where(and(eq(whatsappMessages.storeId, storeId), eq(whatsappMessages.mediaKey, m.from)));
	}
}

/** Everything the merchant said about a draft, typed or spoken. */
export async function draftWords(storeId: string, draftId: string): Promise<string> {
	const rows = await db
		.select({ body: whatsappMessages.body })
		.from(whatsappMessages)
		.where(
			and(
				eq(whatsappMessages.storeId, storeId),
				eq(whatsappMessages.draftId, draftId),
				eq(whatsappMessages.direction, 'in')
			)
		)
		.orderBy(asc(whatsappMessages.createdAt));
	return rows.map((r) => r.body).join('\n');
}

export async function openDraft(storeId: string, userId: string): Promise<WhatsappDraft | null> {
	const [row] = await db
		.select()
		.from(whatsappDrafts)
		.where(
			and(
				eq(whatsappDrafts.storeId, storeId),
				eq(whatsappDrafts.createdBy, userId),
				inArray(whatsappDrafts.status, WA_OPEN)
			)
		)
		.limit(1);
	return row ?? null;
}

export async function getDraft(storeId: string, id: string): Promise<WhatsappDraft | null> {
	const [row] = await db
		.select()
		.from(whatsappDrafts)
		.where(and(eq(whatsappDrafts.storeId, storeId), eq(whatsappDrafts.id, id)))
		.limit(1);
	return row ?? null;
}

/** A new draft, or the one already open if two messages raced. */
export async function startDraft(
	storeId: string,
	userId: string,
	language: WaLanguage
): Promise<WhatsappDraft> {
	const [row] = await db
		.insert(whatsappDrafts)
		.values({ storeId, createdBy: userId, language, fields: emptyFields() })
		.onConflictDoNothing()
		.returning();
	return row ?? (await openDraft(storeId, userId))!;
}

export async function updateDraft(
	storeId: string,
	id: string,
	set: Partial<Pick<WhatsappDraft, 'status' | 'language' | 'fields' | 'photos' | 'productId'>>
) {
	await db
		.update(whatsappDrafts)
		.set({ ...set, updatedAt: new Date() })
		.where(and(eq(whatsappDrafts.storeId, storeId), eq(whatsappDrafts.id, id)));
}

/**
 * Moves a draft on only if it is still where we left it, so a double tap or
 * two people pressing at once settle it once. The draft, or null if it moved.
 */
export async function claimDraft(
	storeId: string,
	id: string,
	from: WhatsappDraft['status'],
	to: WhatsappDraft['status']
): Promise<WhatsappDraft | null> {
	const [row] = await db
		.update(whatsappDrafts)
		.set({ status: to, updatedAt: new Date() })
		.where(
			and(
				eq(whatsappDrafts.storeId, storeId),
				eq(whatsappDrafts.id, id),
				eq(whatsappDrafts.status, from)
			)
		)
		.returning();
	return row ?? null;
}

/** The language a person last chatted in. */
export async function lastLanguage(storeId: string, userId: string): Promise<WaLanguage> {
	const [row] = await db
		.select({ language: whatsappDrafts.language })
		.from(whatsappDrafts)
		.where(and(eq(whatsappDrafts.storeId, storeId), eq(whatsappDrafts.createdBy, userId)))
		.orderBy(desc(whatsappDrafts.updatedAt))
		.limit(1);
	return isWaLanguage(row?.language) ? row.language : 'en';
}

export async function storeOwner(storeId: string) {
	const [row] = await db
		.select({ id: merchantUsers.id, name: merchantUsers.name })
		.from(merchantUsers)
		.where(
			and(
				eq(merchantUsers.storeId, storeId),
				eq(merchantUsers.role, 'owner'),
				eq(merchantUsers.status, 'active')
			)
		)
		.limit(1);
	return row ?? null;
}

export async function personName(storeId: string, userId: string) {
	const [row] = await db
		.select({ name: merchantUsers.name, email: merchantUsers.email })
		.from(merchantUsers)
		.where(and(eq(merchantUsers.storeId, storeId), eq(merchantUsers.id, userId)))
		.limit(1);
	return row?.name || row?.email || 'A staff member';
}

/** Products added by staff on WhatsApp that wait for the owner. */
export async function waitingForOwner(storeId: string) {
	return db
		.select({
			draftId: whatsappDrafts.id,
			productId: products.id,
			name: products.name,
			by: merchantUsers.name,
			at: whatsappDrafts.updatedAt
		})
		.from(whatsappDrafts)
		.innerJoin(
			products,
			and(eq(products.storeId, whatsappDrafts.storeId), eq(products.id, whatsappDrafts.productId))
		)
		.innerJoin(
			merchantUsers,
			and(
				eq(merchantUsers.storeId, whatsappDrafts.storeId),
				eq(merchantUsers.id, whatsappDrafts.createdBy)
			)
		)
		.where(and(eq(whatsappDrafts.storeId, storeId), eq(whatsappDrafts.status, 'owner')))
		.orderBy(asc(whatsappDrafts.updatedAt));
}

/** The draft waiting for the owner for this product, if any. */
export async function approvalFor(storeId: string, productId: string) {
	const [row] = await db
		.select({ id: whatsappDrafts.id, createdBy: whatsappDrafts.createdBy })
		.from(whatsappDrafts)
		.where(
			and(
				eq(whatsappDrafts.storeId, storeId),
				eq(whatsappDrafts.productId, productId),
				eq(whatsappDrafts.status, 'owner')
			)
		)
		.limit(1);
	return row ?? null;
}

export async function approvalCount(storeId: string): Promise<number> {
	const [row] = await db
		.select({ n: sql<number>`count(*)::int` })
		.from(whatsappDrafts)
		.where(and(eq(whatsappDrafts.storeId, storeId), eq(whatsappDrafts.status, 'owner')));
	return row?.n ?? 0;
}

/**
 * The newest message from the bot that still has buttons, so a typed "1"
 * means its first button.
 */
export async function latestButtons(storeId: string, userId: string) {
	const [row] = await db
		.select({ id: whatsappMessages.id, buttons: whatsappMessages.buttons })
		.from(whatsappMessages)
		.where(
			and(
				eq(whatsappMessages.storeId, storeId),
				eq(whatsappMessages.merchantUserId, userId),
				eq(whatsappMessages.direction, 'out'),
				sql`jsonb_array_length(${whatsappMessages.buttons}) > 0`
			)
		)
		.orderBy(desc(whatsappMessages.createdAt))
		.limit(1);
	return row ?? null;
}

/**
 * Takes a button off the person's own chat, with the rest of its message's
 * buttons. The clearing is one statement that still needs the button there,
 * so a double tap, or a tap and a typed "1", act once.
 * Returns all the buttons the message had, or null when this one was already
 * used (or never there).
 */
export async function claimButton(storeId: string, userId: string, id: string) {
	const has = and(
		eq(whatsappMessages.storeId, storeId),
		eq(whatsappMessages.merchantUserId, userId),
		sql`${whatsappMessages.buttons} @> ${JSON.stringify([{ id }])}::jsonb`
	);
	const [msg] = await db
		.select({ id: whatsappMessages.id, buttons: whatsappMessages.buttons })
		.from(whatsappMessages)
		.where(has)
		.limit(1);
	if (!msg?.buttons.some((b) => b.id === id)) return null;
	const rows = await db
		.update(whatsappMessages)
		.set({ buttons: [] })
		.where(and(eq(whatsappMessages.id, msg.id), has))
		.returning({ id: whatsappMessages.id });
	return rows.length ? msg.buttons : null;
}

/** Takes one button (and its message's others) off older messages, e.g. an old menu. */
export async function dropButton(storeId: string, userId: string, id: string) {
	await db
		.update(whatsappMessages)
		.set({ buttons: [] })
		.where(
			and(
				eq(whatsappMessages.storeId, storeId),
				eq(whatsappMessages.merchantUserId, userId),
				sql`${whatsappMessages.buttons} @> ${JSON.stringify([{ id }])}::jsonb`
			)
		);
}

/** True when this person has never chatted with the assistant. */
export async function chatIsEmpty(storeId: string, userId: string) {
	const [row] = await db
		.select({ id: whatsappMessages.id })
		.from(whatsappMessages)
		.where(and(eq(whatsappMessages.storeId, storeId), eq(whatsappMessages.merchantUserId, userId)))
		.limit(1);
	return !row;
}
