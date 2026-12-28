/**
 * Turning a WhatsApp draft into a product, through the same checks as the
 * product form (validateProduct, saveProduct), and the owner's approval.
 */
import { and, asc, eq, sql } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { productImages, products, type WhatsappDraft } from '$lib/server/db/schema-store';
import { addImages, type UploadFile } from '$lib/server/commerce/images';
import { categoryOptions, createCategory, deleteCategory } from '$lib/server/commerce/categories';
import { saveProduct } from '$lib/server/commerce/products';
import { audit } from '$lib/server/platform-ops/audit';
import { deleteObjects, readObject } from '$lib/server/storage/objects';
import { emptyDraft, validateProduct, type ProductStatus } from '$lib/commerce/product-input';
import { MAX_IMAGE_BYTES, sniffImage } from '$lib/commerce/images';
import { skuFor, type WaFields } from '$lib/commerce/whatsapp';
import { paiseToInput } from '$lib/money';
import { movePhotos } from './chat';

export type Published =
	| {
			ok: true;
			productId: string;
			photosFailed: number;
			categoryId: string | null;
			/** The category was made for this product. */
			categoryMade: boolean;
	  }
	| { ok: false };

export async function saveDraftAsProduct(
	storeId: string,
	actorId: string,
	draft: WhatsappDraft,
	status: ProductStatus
): Promise<Published> {
	const f = draft.fields as WaFields;
	if (!f.name || f.pricePaise === null || f.stock === null || !f.hsn || f.gstRateBp === null)
		return { ok: false };

	let categoryId = f.categoryId;
	let categoryMade = false;
	if (!categoryId && f.newCategory) {
		const made = await createCategory(storeId, actorId, f.newCategory);
		categoryMade = made.ok;
		categoryId = made.ok
			? made.id
			: ((await categoryOptions(storeId)).find(
					(c) => c.name.toLowerCase() === f.newCategory!.toLowerCase()
				)?.id ?? null);
	}

	const base = skuFor(f.name);
	let saved: { ok: true; id: string } | null = null;
	for (let n = 1; n <= 6 && !saved; n++) {
		const sku =
			n === 1
				? base
				: n < 6
					? `${base}-${n}`
					: `${base}-${crypto.randomUUID().slice(0, 6).toUpperCase()}`;
		const d = {
			...emptyDraft(),
			name: f.name,
			description: f.description ?? '',
			status,
			categoryId: categoryId ?? '',
			hsnSac: f.hsn,
			gstRateBp: String(f.gstRateBp),
			tags: f.tags.join(','),
			seoTitle: f.seoTitle ?? '',
			seoDescription: f.seoDescription ?? '',
			variants: [
				{
					id: null,
					sku,
					optionValues: [],
					price: paiseToInput(f.pricePaise),
					mrp: paiseToInput(f.mrpPaise),
					stock: String(f.stock),
					trackInventory: true
				}
			]
		};
		const { value, errors } = validateProduct(d);
		if (!value) {
			console.warn(`[whatsapp] Draft for store ${storeId} failed checks:`, Object.keys(errors));
			return { ok: false };
		}
		const res = await saveProduct(storeId, actorId, null, value);
		if (res.ok) saved = res;
		else if (!res.errors.variants) {
			console.warn(`[whatsapp] Draft for store ${storeId} not saved:`, Object.keys(res.errors));
			return { ok: false };
		}
	}
	if (!saved) return { ok: false };

	const photosFailed = await attachPhotos(storeId, actorId, saved.id, draft);
	await audit({
		storeId,
		actorType: 'merchant',
		actorId,
		action: 'whatsapp.product_added',
		metadata: { productId: saved.id, name: f.name, status }
	});
	return { ok: true, productId: saved.id, photosFailed, categoryId, categoryMade };
}

/** The draft's photos go on the product; the chat then shows the product's copies. */
async function attachPhotos(
	storeId: string,
	actorId: string,
	productId: string,
	draft: WhatsappDraft
) {
	const staged = draft.photos;
	if (!staged.length) return 0;
	const files: UploadFile[] = [];
	const used: string[] = [];
	for (const p of staged) {
		const bytes = await readObject(p.key, MAX_IMAGE_BYTES).catch(() => null);
		const kind = bytes && sniffImage(bytes);
		if (!bytes || !kind) continue;
		files.push({ bytes, kind });
		used.push(p.key);
	}
	const added = files.length ? await addImages(storeId, actorId, productId, files) : null;
	if (added?.ok) {
		const rows = await db
			.select({ key: productImages.storageKey })
			.from(productImages)
			.where(and(eq(productImages.storeId, storeId), eq(productImages.productId, productId)))
			.orderBy(asc(productImages.position), asc(productImages.createdAt));
		await movePhotos(
			storeId,
			used.map((from, i) => ({ from, to: rows[i]?.key ?? null }))
		);
		await deleteObjects(staged.map((p) => p.key));
		return staged.length - used.length;
	}
	// The merchant adds them again on the product page; none are left behind.
	await dropPhotos(storeId, draft);
	return staged.length;
}

/** A draft that ends without a product: its waiting photos are deleted. */
export async function dropPhotos(storeId: string, draft: WhatsappDraft) {
	const keys = draft.photos.map((p) => p.key);
	if (!keys.length) return;
	await movePhotos(
		storeId,
		keys.map((from) => ({ from, to: null }))
	);
	await deleteObjects(keys);
}

/** A category made for a declined product goes too, if nothing else is in it. */
export async function dropMadeCategory(storeId: string, actorId: string, f: WaFields) {
	if (!f.categoryMade || !f.categoryId) return;
	const [row] = await db
		.select({ n: sql<number>`count(*)::int` })
		.from(products)
		.where(and(eq(products.storeId, storeId), eq(products.categoryId, f.categoryId)));
	if (!row?.n) await deleteCategory(storeId, actorId, f.categoryId);
}
