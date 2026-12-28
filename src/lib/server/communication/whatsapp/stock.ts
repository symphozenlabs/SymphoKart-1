/**
 * Products already in the store, for the WhatsApp assistant: the list the AI
 * matches against, and stock changes made from the chat. Every query is
 * filtered by the store id from locals.store.
 */
import { and, asc, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { products, productVariants } from '$lib/server/db/schema-store';
import { addStock } from '$lib/server/commerce/expenses';
import { audit } from '$lib/server/platform-ops/audit';
import { istDay } from '$lib/commerce/sales-period';
import { stockAfter, type StockAction } from '$lib/commerce/whatsapp';

/** Enough for most shops; the newest first, so a large shop's recent products match. */
const LIST_LIMIT = 300;

export type StoreVariant = {
	id: string;
	label: string;
	stock: number;
	trackInventory: boolean;
};
export type StoreItem = { ref: string; productId: string; name: string; variants: StoreVariant[] };

const optionLabel = (values: string[]) => values.filter(Boolean).join(' / ');

/** The store's products that are not archived, each with a short ref for the AI. */
export async function storeItems(storeId: string): Promise<StoreItem[]> {
	const list = await db
		.select({ id: products.id, name: products.name })
		.from(products)
		.where(and(eq(products.storeId, storeId), ne(products.status, 'archived')))
		.orderBy(desc(products.updatedAt))
		.limit(LIST_LIMIT);
	if (!list.length) return [];
	const variants = await db
		.select({
			id: productVariants.id,
			productId: productVariants.productId,
			optionValues: productVariants.optionValues,
			stock: productVariants.stock,
			trackInventory: productVariants.trackInventory
		})
		.from(productVariants)
		.where(
			and(
				eq(productVariants.storeId, storeId),
				inArray(
					productVariants.productId,
					list.map((p) => p.id)
				)
			)
		)
		.orderBy(asc(productVariants.position));
	return list.map((p, i) => ({
		ref: String(i + 1),
		productId: p.id,
		name: p.name,
		variants: variants
			.filter((v) => v.productId === p.id)
			.map((v) => ({
				id: v.id,
				label: optionLabel(v.optionValues),
				stock: v.stock,
				trackInventory: v.trackInventory
			}))
	}));
}

/** What the AI is shown: names, and options only when there are several. */
export const itemsForAi = (items: StoreItem[]) =>
	items.map((p) => ({
		ref: p.ref,
		name: p.name,
		...(p.variants.length > 1 ? { options: p.variants.map((v) => v.label) } : {})
	}));

/** The variant the merchant named, or the only one. Null when it is not clear. */
export function pickVariant(item: StoreItem, named: string): StoreVariant | null {
	if (item.variants.length === 1) return item.variants[0]!;
	const key = (s: string) =>
		s
			.toLowerCase()
			.replace(/[\s/]+/g, ' ')
			.trim();
	if (!named) return null;
	return item.variants.find((v) => key(v.label) === key(named)) ?? null;
}

export async function variantNow(storeId: string, variantId: string) {
	const [row] = await db
		.select({
			productId: products.id,
			name: products.name,
			optionValues: productVariants.optionValues,
			stock: productVariants.stock,
			trackInventory: productVariants.trackInventory
		})
		.from(productVariants)
		.innerJoin(
			products,
			and(eq(products.storeId, productVariants.storeId), eq(products.id, productVariants.productId))
		)
		.where(and(eq(productVariants.storeId, storeId), eq(productVariants.id, variantId)))
		.limit(1);
	if (!row) return null;
	const opt = optionLabel(row.optionValues);
	return { ...row, label: opt ? `${row.name} · ${opt}` : row.name };
}

/**
 * Changes one variant's stock from the chat. Adding goes through Add stock
 * (no cost: the merchant can enter it in Stock); setting and taking off are
 * one statement each, so two changes at once both count.
 */
export async function changeStock(
	storeId: string,
	actorId: string,
	variantId: string,
	action: StockAction,
	qty: number
): Promise<{ productId: string; label: string; stock: number } | null> {
	const now = await variantNow(storeId, variantId);
	if (!now || !now.trackInventory) return null;
	if (action === 'stockadd') {
		const done = await addStock(storeId, actorId, variantId, {
			quantity: qty,
			costPaise: null,
			spentOn: istDay(Date.now()),
			note: 'Added on WhatsApp'
		});
		return done ? { productId: now.productId, label: now.label, stock: done.stock } : null;
	}
	const value =
		action === 'stockset'
			? sql`${stockAfter('stockset', 0, qty)}::int`
			: sql`greatest(${productVariants.stock} - ${qty}::int, 0)`;
	const [row] = await db
		.update(productVariants)
		.set({ stock: value, updatedAt: new Date() })
		.where(
			and(
				eq(productVariants.storeId, storeId),
				eq(productVariants.id, variantId),
				eq(productVariants.trackInventory, true)
			)
		)
		.returning({ stock: productVariants.stock });
	if (!row) return null;
	await audit({
		storeId,
		actorType: 'merchant',
		actorId,
		action: 'catalog.stock_updated',
		metadata: { variants: 1, via: 'whatsapp', from: now.stock, to: row.stock }
	});
	return { productId: now.productId, label: now.label, stock: row.stock };
}
