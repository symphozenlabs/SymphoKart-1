/**
 * Adding products by WhatsApp: the rules and words that need no database.
 *
 * The merchant sends photos and a text or voice note; Gemini reads them into
 * fields; the server checks what is still missing, asks for it, shows a
 * preview and waits for a yes. Price and stock are never guessed: a number
 * counts only when the merchant said it.
 *
 * Replies go out in the merchant's language: English, Tamil or Thanglish
 * (Tamil written in English letters). The listing itself is always English.
 */
import { formatRupees } from '$lib/format';
import { hsnSacProblem, isGstRate } from '$lib/tenant/gst';
import { suggestGstRate } from '$lib/tenant/hsn-rates';

export const WA_LANGUAGES = ['en', 'ta', 'tanglish'] as const;
export type WaLanguage = (typeof WA_LANGUAGES)[number];
export const isWaLanguage = (v: unknown): v is WaLanguage =>
	typeof v === 'string' && (WA_LANGUAGES as readonly string[]).includes(v);

/** Messages read by the AI per store and India calendar month (SymphoKart pays for them). */
export const WA_MESSAGES_PER_MONTH = 300;
export const WA_TEXT_MAX = 2000;
export const WA_AUDIO_MAX_SECONDS = 120;
/** 16 kHz mono WAV for 2 minutes is 3.84 MB, under Vercel's 4.5 MB request limit. */
export const WA_AUDIO_MAX_BYTES = 4_000_000;
/** Photos the AI looks at each time; every photo still goes on the product. */
export const WA_PHOTOS_TO_AI = 3;

/**
 * collecting: photos came, no details yet. asking: details came, something is
 * missing. review: complete, waiting for the sender's yes. owner: a staff
 * member said yes, the product is a hidden draft waiting for the owner.
 */
export const WA_DRAFT_STATUSES = [
	'collecting',
	'asking',
	'review',
	'owner',
	'published',
	'declined',
	'cancelled'
] as const;
export type WaDraftStatus = (typeof WA_DRAFT_STATUSES)[number];
/** A sender works on one of these at a time. */
export const WA_OPEN: WaDraftStatus[] = ['collecting', 'asking', 'review'];

export type WaFields = {
	name: string | null;
	description: string | null;
	/** One of the store's categories… */
	categoryId: string | null;
	/** …or a new one, made when the product is saved. */
	newCategory: string | null;
	pricePaise: number | null;
	mrpPaise: number | null;
	stock: number | null;
	hsn: string | null;
	gstRateBp: number | null;
	tags: string[];
	seoTitle: string | null;
	seoDescription: string | null;
	/** The merchant said the GST rate; otherwise it follows the HSN code. */
	gstSaid: boolean;
	/** Set when saved: the category was made for this product. */
	categoryMade?: boolean;
	/** The merchant chose the category (or no category): the AI never picks it. */
	categoryChosen?: boolean;
	/** The AI's idea for a new category, offered as a button. */
	categoryGuess?: string | null;
	/** The product is already in the store: the merchant is offered to add to its stock. */
	existing?: WaExisting | null;
	/** The merchant said it is a different product from the one that looked the same. */
	notExisting?: boolean;
	/** The merchant said they have no photo, so it is not asked again. */
	photoSkipped?: boolean;
};

export type WaExisting = { productId: string; name: string; variantId: string | null };

export const emptyFields = (): WaFields => ({
	name: null,
	description: null,
	categoryId: null,
	newCategory: null,
	pricePaise: null,
	mrpPaise: null,
	stock: null,
	hsn: null,
	gstRateBp: null,
	tags: [],
	seoTitle: null,
	seoDescription: null,
	gstSaid: false
});

export type WaMissing = 'name' | 'price' | 'stock' | 'category' | 'hsn' | 'gst';

/**
 * What still has to be asked before the preview, in the order it is asked.
 * A product already in the store only needs how many came in.
 */
export function missingFields(f: WaFields): WaMissing[] {
	const out: WaMissing[] = [];
	const noStock = f.stock === null || !Number.isInteger(f.stock) || f.stock < 0;
	if (f.existing) return noStock ? ['stock'] : [];
	if (!f.name || f.name.trim().length < 2) out.push('name');
	if (f.pricePaise === null || f.pricePaise < 100) out.push('price');
	if (noStock) out.push('stock');
	if (!f.categoryChosen) out.push('category');
	if (!f.hsn || hsnSacProblem(f.hsn)) out.push('hsn');
	else if (f.gstRateBp === null || !isGstRate(f.gstRateBp)) out.push('gst');
	return out;
}

/**
 * True when the merchant's own words contain this number, so the AI cannot
 * slip in a price or a stock count that nobody said. "1,200", "1200" and
 * "1200.00" all count for 1200.
 */
export function saidNumber(words: string, n: number): boolean {
	const text = words.replace(/(\d),(?=\d)/g, '$1');
	const forms = Number.isInteger(n) ? [String(n), `${n}.00`, `${n}.0`] : [n.toFixed(2), String(n)];
	return forms.some((f) => new RegExp(`(^|[^\\d.])${f.replace('.', '\\.')}(?!\\.?\\d)`).test(text));
}

/**
 * True when the merchant said this GST rate as a rate: "18%", "GST 18",
 * "18 percent" or "18 சதவீதம்". A bare 5 that was the stock count does not count.
 */
export function saidRate(words: string, pct: number): boolean {
	const n = String(pct).replace('.', '\\.');
	return (
		new RegExp(`(^|[^\\d.])${n}\\s*(%|percent|per cent|சதவீத|sathaveetham|sadhaveedham)`, 'i').test(
			words
		) || new RegExp(`(gst|ஜிஎஸ்டி)[^\\d]{0,12}${n}(?!\\.?\\d)`, 'i').test(words)
	);
}

/** A short command, so a plain "1" or "yes" needs no AI. */
export function command(text: string): 'yes' | 'change' | 'cancel' | null {
	const t = text
		.trim()
		.toLowerCase()
		.replace(/[.!\s]+$/u, '');
	if (['1', 'yes', 'ok', 'okay', 'publish', 'sari', 'seri', 'podu', 'ஆம்', 'சரி'].includes(t))
		return 'yes';
	if (['2', 'change', 'edit', 'maathu', 'mathu', 'மாற்று'].includes(t)) return 'change';
	if (['3', 'cancel', 'venda', 'vendam', 'வேண்டாம்', 'ரத்து'].includes(t)) return 'cancel';
	return null;
}

/** A SKU from the name: RED-COTTON-SAREE. The server adds a number if it is taken. */
export function skuFor(name: string): string {
	const words = name
		.normalize('NFKD')
		.toUpperCase()
		.replace(/[^A-Z0-9]+/g, ' ')
		.trim()
		.split(' ')
		.filter(Boolean);
	let sku = '';
	for (const w of words) {
		const next = sku ? `${sku}-${w}` : w;
		if (next.length > 40) break;
		sku = next;
	}
	return sku || 'ITEM';
}

/**
 * The price of one piece before GST, for the clothing rule (5% up to ₹2,500,
 * 18% above). Like the product form, it takes 5% out of a price that includes GST.
 */
export const piecePaise = (pricePaise: number, includesGst: boolean) =>
	includesGst ? Math.round((pricePaise * 10000) / 10500) : pricePaise;

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

type Words = {
	photoFirst: string;
	photosSoFar: (n: number) => string;
	ask: string;
	q: Record<WaMissing, string>;
	preview: string;
	stock: (n: number) => string;
	category: string;
	newCategory: string;
	photos: (n: number) => string;
	noPhoto: string;
	choose: string;
	buttons: { publish: string; change: string; cancel: string; approve: string; decline: string };
	changeWhat: string;
	cancelled: (name: string) => string;
	live: (name: string) => string;
	sentToOwner: (name: string, owner: string) => string;
	ownerAsk: (staff: string) => string;
	approved: (name: string) => string;
	declined: (name: string) => string;
	ownerApproved: (name: string) => string;
	ownerDeclined: (name: string) => string;
	finishFirst: (name: string) => string;
	noAi: string;
	limit: string;
	busy: string;
	unclear: string;
	tooLong: string;
	badPhoto: string;
	tooManyPhotos: string;
	notOwner: string;
	handled: string;
	failed: string;
	maybe: string;
	photosLost: string;
	badVoice: string;
	noCategory: string;
	newCategoryButton: (name: string) => string;
	newProduct: string;
	existsAsk: (name: string, stock: number) => string;
	existsOffer: (name: string, stock: number) => string;
	existsWhich: (name: string) => string;
	stockNow: (label: string, stock: number) => string;
	stockAddOrSet: string;
	stockWhich: (name: string) => string;
	stockAdd: (qty: number, to: number) => string;
	stockSet: (qty: number) => string;
	stockLess: (qty: number, to: number) => string;
	stockNo: string;
	stockDone: (label: string, stock: number) => string;
	stockKept: string;
	stockHow: string;
	stockNotFound: string;
	stockNotTracked: (label: string) => string;
	stockFailed: string;
	hello: (name: string) => string;
	anythingElse: string;
	menuAdd: string;
	menuStock: string;
	askPhoto: string;
	skipPhoto: string;
	stockPick: string;
	stockWhat: (label: string, stock: number) => string;
	stockMore: string;
	stockSold: string;
	stockCount: string;
	howMany: Record<StockAction, string>;
	typeNumber: string;
	noProducts: string;
	notSure: string;
};

export const WORDS: Record<WaLanguage, Words> = {
	en: {
		photoFirst:
			'Got your photo. Now tell me about it: the product name, the selling price and how many you have. You can type or send a voice note.',
		photosSoFar: (n) => `Got it, ${n} ${n === 1 ? 'photo' : 'photos'} so far.`,
		ask: 'Almost there. Please tell me:',
		q: {
			name: 'What is the product called?',
			price: 'What is the selling price in ₹?',
			stock: 'How many do you have in stock?',
			category: 'Which category does it go in? Tap one below, or type a category name.',
			hsn: 'What is its HSN code? It is on your purchase bill (4 to 8 digits).',
			gst: 'What GST rate does it have? For example 5% or 18%.'
		},
		preview: 'Here is your product:',
		stock: (n) => `${n} in stock`,
		category: 'Category',
		newCategory: 'new',
		photos: (n) => `${n} ${n === 1 ? 'photo' : 'photos'}`,
		noPhoto: 'No photo yet. Send one if you like.',
		choose: 'Reply 1 to put it in your store, 2 to change something, 3 to cancel.',
		buttons: {
			publish: 'Put in store',
			change: 'Change',
			cancel: 'Cancel',
			approve: 'Approve',
			decline: 'Decline'
		},
		changeWhat: 'Tell me what to change. For example: "price 999" or "stock 10".',
		cancelled: (name) =>
			`Cancelled${name ? ` "${name}"` : ''}. Send a photo whenever you want to add a product.`,
		live: (name) => `Done. "${name}" is now in your store.`,
		sentToOwner: (name, owner) =>
			`Sent "${name}" to ${owner} for approval. I will tell you when it is approved.`,
		ownerAsk: (staff) =>
			`${staff} added a product on WhatsApp. Approve it to put it in your store.`,
		approved: (name) => `"${name}" was approved and is now in your store.`,
		declined: (name) => `"${name}" was not approved, so it was not added to your store.`,
		ownerApproved: (name) => `Approved. "${name}" is now in your store.`,
		ownerDeclined: (name) => `Declined. "${name}" was removed.`,
		finishFirst: (name) =>
			`You are still adding "${name}". Reply 1 to put it in your store or 3 to cancel it, then send the next product.`,
		noAi: 'Adding products by chat is not available right now. Please add the product in the admin.',
		limit:
			'This store has used all its chat messages for this month. Please add products in the admin until next month.',
		busy: 'Sorry, I could not read that just now. Please send it again in a minute.',
		unclear:
			'Sorry, I did not understand. Send a photo of the product, then its name, price and how many you have.',
		tooLong: 'Voice notes can be up to 2 minutes.',
		badPhoto: 'Please send the photo as JPEG, PNG or WebP, up to 4 MB.',
		tooManyPhotos: 'A product can have up to 10 photos.',
		notOwner: 'Only the store owner can approve products.',
		handled: 'This product was already handled.',
		failed: 'Sorry, I could not save the product. Please try again, or add it in the admin.',
		maybe: 'It may be one of these:',
		photosLost: 'Some photos could not be added. Please add them on the product page.',
		badVoice: 'Sorry, I could not play that voice note. Please record it again.',
		noCategory: 'No category',
		newCategoryButton: (name) => `New: ${name}`,
		newProduct: 'New product',
		existsAsk: (name, stock) =>
			`"${name}" is already in your store, with ${stock} in stock. How many more did you get?`,
		existsOffer: (name, stock) =>
			`"${name}" is already in your store, with ${stock} in stock. Add these to its stock, or is it a different product?`,
		existsWhich: (name) =>
			`"${name}" is already in your store. Which one did you get more of? Or is it a different product?`,
		stockNow: (label, stock) => `*${label}* has ${stock} in stock now.`,
		stockAddOrSet: 'Add to it, or set it to that number?',
		stockWhich: (name) => `Which "${name}"?`,
		stockAdd: (qty, to) => `Add ${qty} → ${to}`,
		stockSet: (qty) => `Set to ${qty}`,
		stockLess: (qty, to) => `Take off ${qty} → ${to}`,
		stockNo: 'No change',
		stockDone: (label, stock) => `Done. "${label}" now has ${stock} in stock.`,
		stockKept: 'OK, nothing changed.',
		stockHow:
			'Say the product and the number together, for example: "cotton saree stock 20" or "add 5 cotton saree".',
		stockNotFound:
			'I could not find that product in your store. Say its name as it is in your store.',
		stockNotTracked: (label) =>
			`"${label}" is set to never run out, so it has no stock count. You can change that on its product page.`,
		stockFailed: 'Sorry, the stock could not be changed. Please try again, or change it in Stock.',
		hello: (name) =>
			`Hello${name ? ` ${name}` : ''}! I can add products to your store and change their stock. You can write or speak in English, Tamil or Thanglish. What would you like to do?`,
		anythingElse: 'Anything else?',
		menuAdd: 'Add a product',
		menuStock: 'Change stock',
		askPhoto: 'Send a photo of the product. If you have none, tap Skip photo.',
		skipPhoto: 'Skip photo',
		stockPick: 'Which product? Tap one, or type its name.',
		stockWhat: (label, stock) => `*${label}* has ${stock} in stock. What changed?`,
		stockMore: 'More came',
		stockSold: 'Some sold',
		stockCount: 'Set the count',
		howMany: {
			stockadd: 'How many came?',
			stockless: 'How many were sold or taken out?',
			stockset: 'How many are there now?'
		},
		typeNumber: 'Please type the number, for example 5.',
		noProducts: 'Your store has no products yet. Add one first.',
		notSure: 'Sorry, I did not get that. What would you like to do?'
	},
	ta: {
		photoFirst:
			'புகைப்படம் கிடைத்தது. இப்போது பொருளின் பெயர், விற்பனை விலை, கையிருப்பில் எத்தனை உள்ளன என்று சொல்லுங்கள். டைப் செய்யலாம் அல்லது வாய்ஸ் நோட் அனுப்பலாம்.',
		photosSoFar: (n) => `சரி, இதுவரை ${n} புகைப்படங்கள்.`,
		ask: 'இன்னும் கொஞ்சம் தான். இவற்றைச் சொல்லுங்கள்:',
		q: {
			name: 'பொருளின் பெயர் என்ன?',
			price: 'விற்பனை விலை எவ்வளவு (₹)?',
			stock: 'கையிருப்பில் எத்தனை உள்ளன?',
			category: 'இது எந்த வகையில் சேர வேண்டும்? கீழே ஒன்றைத் தொடுங்கள், அல்லது வகையின் பெயரை டைப் செய்யுங்கள்.',
			hsn: 'இதன் HSN குறியீடு என்ன? வாங்கிய பில்லில் இருக்கும் (4 முதல் 8 இலக்கங்கள்).',
			gst: 'இதற்கு GST எத்தனை சதவீதம்? உதாரணமாக 5% அல்லது 18%.'
		},
		preview: 'உங்கள் பொருள்:',
		stock: (n) => `கையிருப்பு ${n}`,
		category: 'வகை',
		newCategory: 'புதியது',
		photos: (n) => `${n} புகைப்பட${n === 1 ? 'ம்' : 'ங்கள்'}`,
		noPhoto: 'இன்னும் புகைப்படம் இல்லை. வேண்டுமானால் அனுப்புங்கள்.',
		choose: '1 – கடையில் சேர்க்க, 2 – ஏதாவது மாற்ற, 3 – ரத்து செய்ய.',
		buttons: {
			publish: 'கடையில் சேர்',
			change: 'மாற்று',
			cancel: 'ரத்து',
			approve: 'ஒப்புதல்',
			decline: 'நிராகரி'
		},
		changeWhat: 'என்ன மாற்ற வேண்டும் என்று சொல்லுங்கள். உதாரணம்: "விலை 999" அல்லது "ஸ்டாக் 10".',
		cancelled: (name) =>
			`${name ? `"${name}" ` : ''}ரத்து செய்யப்பட்டது. புதிய பொருளைச் சேர்க்க எப்போது வேண்டுமானாலும் புகைப்படம் அனுப்புங்கள்.`,
		live: (name) => `முடிந்தது. "${name}" இப்போது உங்கள் கடையில் உள்ளது.`,
		sentToOwner: (name, owner) =>
			`"${name}" ஒப்புதலுக்காக ${owner} அவர்களுக்கு அனுப்பப்பட்டது. ஒப்புதல் கிடைத்ததும் சொல்கிறேன்.`,
		ownerAsk: (staff) =>
			`${staff} WhatsApp மூலம் ஒரு பொருளைச் சேர்த்துள்ளார். கடையில் சேர்க்க ஒப்புதல் தாருங்கள்.`,
		approved: (name) => `"${name}" ஒப்புதல் பெற்று இப்போது கடையில் உள்ளது.`,
		declined: (name) => `"${name}" ஒப்புதல் பெறவில்லை, அதனால் கடையில் சேர்க்கப்படவில்லை.`,
		ownerApproved: (name) => `ஒப்புதல் அளிக்கப்பட்டது. "${name}" இப்போது கடையில் உள்ளது.`,
		ownerDeclined: (name) => `நிராகரிக்கப்பட்டது. "${name}" நீக்கப்பட்டது.`,
		finishFirst: (name) =>
			`நீங்கள் இன்னும் "${name}" சேர்த்துக்கொண்டிருக்கிறீர்கள். கடையில் சேர்க்க 1, ரத்து செய்ய 3 அனுப்புங்கள், பிறகு அடுத்த பொருளை அனுப்புங்கள்.`,
		noAi: 'இப்போது சாட் மூலம் பொருள் சேர்க்க முடியாது. அட்மினில் சேர்க்கவும்.',
		limit: 'இந்த மாதத்துக்கான சாட் செய்திகள் முடிந்துவிட்டன. அடுத்த மாதம் வரை அட்மினில் பொருட்களைச் சேர்க்கவும்.',
		busy: 'மன்னிக்கவும், இப்போது படிக்க முடியவில்லை. ஒரு நிமிடம் கழித்து மீண்டும் அனுப்புங்கள்.',
		unclear:
			'மன்னிக்கவும், புரியவில்லை. பொருளின் புகைப்படத்தை அனுப்பி, அதன் பெயர், விலை, கையிருப்பு சொல்லுங்கள்.',
		tooLong: 'வாய்ஸ் நோட் 2 நிமிடம் வரை இருக்கலாம்.',
		badPhoto: 'புகைப்படத்தை JPEG, PNG அல்லது WebP ஆக, 4 MB வரை அனுப்புங்கள்.',
		tooManyPhotos: 'ஒரு பொருளுக்கு 10 புகைப்படங்கள் வரை.',
		notOwner: 'கடை உரிமையாளர் மட்டுமே ஒப்புதல் தர முடியும்.',
		handled: 'இந்தப் பொருள் ஏற்கனவே கையாளப்பட்டது.',
		failed: 'மன்னிக்கவும், பொருளைச் சேமிக்க முடியவில்லை. மீண்டும் முயலுங்கள் அல்லது அட்மினில் சேர்க்கவும்.',
		maybe: 'இவற்றில் ஒன்றாக இருக்கலாம்:',
		photosLost: 'சில புகைப்படங்களைச் சேர்க்க முடியவில்லை. பொருள் பக்கத்தில் சேர்க்கவும்.',
		badVoice: 'மன்னிக்கவும், அந்த வாய்ஸ் நோட்டை இயக்க முடியவில்லை. மீண்டும் பதிவு செய்யுங்கள்.',
		noCategory: 'வகை இல்லை',
		newCategoryButton: (name) => `புதியது: ${name}`,
		newProduct: 'புதிய பொருள்',
		existsAsk: (name, stock) =>
			`"${name}" ஏற்கனவே உங்கள் கடையில் உள்ளது, கையிருப்பு ${stock}. இன்னும் எத்தனை வந்தன?`,
		existsOffer: (name, stock) =>
			`"${name}" ஏற்கனவே உங்கள் கடையில் உள்ளது, கையிருப்பு ${stock}. இவற்றை அதன் கையிருப்பில் சேர்க்கவா, அல்லது இது வேறு பொருளா?`,
		existsWhich: (name) =>
			`"${name}" ஏற்கனவே உங்கள் கடையில் உள்ளது. எதில் கூடுதலாக வந்தது? அல்லது இது வேறு பொருளா?`,
		stockNow: (label, stock) => `*${label}* – இப்போது கையிருப்பு ${stock}.`,
		stockAddOrSet: 'இதனுடன் சேர்க்கவா, அல்லது அந்த எண்ணாக மாற்றவா?',
		stockWhich: (name) => `எந்த "${name}"?`,
		stockAdd: (qty, to) => `${qty} சேர் → ${to}`,
		stockSet: (qty) => `${qty} ஆக மாற்று`,
		stockLess: (qty, to) => `${qty} குறை → ${to}`,
		stockNo: 'மாற்ற வேண்டாம்',
		stockDone: (label, stock) => `முடிந்தது. "${label}" கையிருப்பு இப்போது ${stock}.`,
		stockKept: 'சரி, எதுவும் மாற்றப்படவில்லை.',
		stockHow:
			'பொருளின் பெயரையும் எண்ணையும் சேர்த்துச் சொல்லுங்கள். உதாரணம்: "காட்டன் சேலை ஸ்டாக் 20" அல்லது "காட்டன் சேலை 5 சேர்".',
		stockNotFound: 'அந்தப் பொருள் உங்கள் கடையில் கிடைக்கவில்லை. கடையில் உள்ள பெயரைச் சொல்லுங்கள்.',
		stockNotTracked: (label) =>
			`"${label}" ஒருபோதும் தீராது என அமைக்கப்பட்டுள்ளது, அதனால் கையிருப்பு எண் இல்லை. பொருள் பக்கத்தில் மாற்றலாம்.`,
		stockFailed:
			'மன்னிக்கவும், கையிருப்பை மாற்ற முடியவில்லை. மீண்டும் முயலுங்கள் அல்லது Stock பக்கத்தில் மாற்றுங்கள்.',
		hello: (name) =>
			`வணக்கம்${name ? ` ${name}` : ''}! உங்கள் கடையில் பொருட்களைச் சேர்க்கவும் கையிருப்பை மாற்றவும் நான் உதவுவேன். ஆங்கிலம், தமிழ் அல்லது தங்கிலீஷில் எழுதலாம் அல்லது பேசலாம். என்ன செய்ய வேண்டும்?`,
		anythingElse: 'வேறு ஏதாவது?',
		menuAdd: 'பொருள் சேர்',
		menuStock: 'கையிருப்பு மாற்று',
		askPhoto: 'பொருளின் புகைப்படத்தை அனுப்புங்கள். புகைப்படம் இல்லையென்றால் "புகைப்படம் வேண்டாம்" என்பதைத் தொடுங்கள்.',
		skipPhoto: 'புகைப்படம் வேண்டாம்',
		stockPick: 'எந்தப் பொருள்? ஒன்றைத் தொடுங்கள், அல்லது அதன் பெயரை டைப் செய்யுங்கள்.',
		stockWhat: (label, stock) => `*${label}* – இப்போது கையிருப்பு ${stock}. என்ன மாற்றம்?`,
		stockMore: 'புதிதாக வந்தது',
		stockSold: 'விற்றது',
		stockCount: 'எண்ணிக்கையை மாற்று',
		howMany: {
			stockadd: 'எத்தனை வந்தது?',
			stockless: 'எத்தனை விற்றது அல்லது எடுக்கப்பட்டது?',
			stockset: 'இப்போது எத்தனை இருக்கிறது?'
		},
		typeNumber: 'எண்ணை டைப் செய்யுங்கள், உதாரணமாக 5.',
		noProducts: 'உங்கள் கடையில் இன்னும் பொருட்கள் இல்லை. முதலில் ஒன்றைச் சேர்க்கவும்.',
		notSure: 'மன்னிக்கவும், புரியவில்லை. என்ன செய்ய வேண்டும்?'
	},
	tanglish: {
		photoFirst:
			'Photo vandhuduchu. Ippo product peru, selling price, stock la evlo irukku nu sollunga. Type pannalam illa voice note anuppalam.',
		photosSoFar: (n) => `Seri, ippo varaikkum ${n} photos.`,
		ask: 'Konjam dhaan baaki. Idhai sollunga:',
		q: {
			name: 'Product peru enna?',
			price: 'Selling price evlo (₹)?',
			stock: 'Stock la evlo irukku?',
			category:
				'Idhu endha category la varanum? Keezha onna thodunga, illa category peru type pannunga.',
			hsn: 'HSN code enna? Purchase bill la irukkum (4 to 8 digits).',
			gst: 'GST evlo percent? Udharanama 5% illa 18%.'
		},
		preview: 'Unga product:',
		stock: (n) => `stock la ${n}`,
		category: 'Category',
		newCategory: 'pudhusu',
		photos: (n) => `${n} ${n === 1 ? 'photo' : 'photos'}`,
		noPhoto: 'Innum photo illa. Venumna anuppunga.',
		choose: '1 – store la podunga, 2 – edhavadhu maathanum, 3 – cancel.',
		buttons: {
			publish: 'Store la podu',
			change: 'Maathu',
			cancel: 'Cancel',
			approve: 'Approve',
			decline: 'Decline'
		},
		changeWhat: 'Enna maathanum nu sollunga. Udharanam: "price 999" illa "stock 10".',
		cancelled: (name) =>
			`${name ? `"${name}" ` : ''}cancel aayiduchu. Pudhu product add panna eppo venumnaalum photo anuppunga.`,
		live: (name) => `Mudinjudhu. "${name}" ippo unga store la irukku.`,
		sentToOwner: (name, owner) =>
			`"${name}" approval ku ${owner} kitta anuppiyaachu. Approve aanadhum solren.`,
		ownerAsk: (staff) =>
			`${staff} WhatsApp la oru product add pannirukkaanga. Store la poda approve pannunga.`,
		approved: (name) => `"${name}" approve aagi ippo store la irukku.`,
		declined: (name) => `"${name}" approve aagala, adhanala store la podala.`,
		ownerApproved: (name) => `Approve panniyaachu. "${name}" ippo store la irukku.`,
		ownerDeclined: (name) => `Decline panniyaachu. "${name}" remove aayiduchu.`,
		finishFirst: (name) =>
			`Neenga innum "${name}" add pannitu irukeenga. Store la poda 1, cancel panna 3 anuppunga, apram adutha product anuppunga.`,
		noAi: 'Ippo chat la product add panna mudiyadhu. Admin la add pannunga.',
		limit:
			'Indha maasathukkana chat messages mudinjiduchu. Adutha maasam varaikkum admin la product add pannunga.',
		busy: 'Sorry, ippo padikka mudiyala. Oru nimisham kalichu thirumba anuppunga.',
		unclear: 'Sorry, puriyala. Product photo anuppi, adhoda peru, price, stock sollunga.',
		tooLong: 'Voice note 2 nimisham varaikkum dhaan.',
		badPhoto: 'Photo JPEG, PNG illa WebP ah, 4 MB kulla anuppunga.',
		tooManyPhotos: 'Oru product ku 10 photos varaikkum dhaan.',
		notOwner: 'Store owner mattum dhaan approve panna mudiyum.',
		handled: 'Indha product already mudinjiduchu.',
		failed:
			'Sorry, product save panna mudiyala. Thirumba try pannunga, illa admin la add pannunga.',
		maybe: 'Idhula onna irukkalam:',
		photosLost: 'Sila photos add aagala. Product page la add pannunga.',
		badVoice: 'Sorry, andha voice note play aagala. Thirumba record pannunga.',
		noCategory: 'Category venam',
		newCategoryButton: (name) => `Pudhusu: ${name}`,
		newProduct: 'Pudhu product',
		existsAsk: (name, stock) =>
			`"${name}" already unga store la irukku, stock la ${stock}. Innum evlo vandhuchu?`,
		existsOffer: (name, stock) =>
			`"${name}" already unga store la irukku, stock la ${stock}. Idha stock la serkkava, illa idhu vera product ah?`,
		existsWhich: (name) =>
			`"${name}" already unga store la irukku. Edhula innum vandhuchu? Illa idhu vera product ah?`,
		stockNow: (label, stock) => `*${label}* – ippo stock la ${stock}.`,
		stockAddOrSet: 'Idhoda serkkava, illa andha number ah maathava?',
		stockWhich: (name) => `Endha "${name}"?`,
		stockAdd: (qty, to) => `${qty} seru → ${to}`,
		stockSet: (qty) => `${qty} ah maathu`,
		stockLess: (qty, to) => `${qty} kurai → ${to}`,
		stockNo: 'Maatha venam',
		stockDone: (label, stock) => `Mudinjudhu. "${label}" ippo stock la ${stock}.`,
		stockKept: 'Seri, edhuvum maathala.',
		stockHow:
			'Product peru, number rendum serthu sollunga. Udharanam: "cotton saree stock 20" illa "cotton saree 5 add pannu".',
		stockNotFound: 'Andha product unga store la illa. Store la irukura peyara sollunga.',
		stockNotTracked: (label) =>
			`"${label}" eppovum theeradhu nu set pannirukku, adhanala stock count illa. Product page la maathalam.`,
		stockFailed:
			'Sorry, stock maatha mudiyala. Thirumba try pannunga, illa Stock page la maathunga.',
		hello: (name) =>
			`Vanakkam${name ? ` ${name}` : ''}! Unga store la product add panna, stock maatha naan help pannuven. English, Tamil illa Thanglish la type pannalam illa pesalam. Enna pannanum?`,
		anythingElse: 'Vera edhavadhu?',
		menuAdd: 'Product add pannu',
		menuStock: 'Stock maathu',
		askPhoto: 'Product photo anuppunga. Photo illana "Photo vendam" thodunga.',
		skipPhoto: 'Photo vendam',
		stockPick: 'Endha product? Onna thodunga, illa adhoda peru type pannunga.',
		stockWhat: (label, stock) => `*${label}* – ippo stock la ${stock}. Enna maarichu?`,
		stockMore: 'Pudhusa vandhuchu',
		stockSold: 'Vithuduchu',
		stockCount: 'Count maathu',
		howMany: {
			stockadd: 'Evlo vandhuchu?',
			stockless: 'Evlo vithuchu illa eduthaanga?',
			stockset: 'Ippo evlo irukku?'
		},
		typeNumber: 'Number type pannunga, udharanathukku 5.',
		noProducts: 'Unga store la innum product illa. Mudhalla onnu add pannunga.',
		notSure: 'Sorry, puriyala. Enna pannanum?'
	}
};

/** The questions for what is missing, in one message. */
export function askText(lang: WaLanguage, missing: WaMissing[]): string {
	const w = WORDS[lang];
	if (missing.length === 1) return w.q[missing[0]!];
	return [w.ask, ...missing.map((m) => `• ${w.q[m]}`)].join('\n');
}

/** The preview the sender (or the owner) says yes to. Asterisks are WhatsApp's bold. */
export function previewText(
	lang: WaLanguage,
	f: WaFields,
	category: string | null,
	/** Null leaves the photo line out (the owner's copy). */
	photos: number | null,
	hsnName: string | null = null
): string {
	const w = WORDS[lang];
	const money = [
		formatRupees(f.pricePaise ?? 0),
		...(f.mrpPaise && f.mrpPaise > (f.pricePaise ?? 0) ? [`MRP ${formatRupees(f.mrpPaise)}`] : []),
		w.stock(f.stock ?? 0)
	].join(' · ');
	const lines = [
		`*${f.name ?? ''}*`,
		money,
		...(category
			? [`${w.category}: ${category}${f.newCategory ? ` (${w.newCategory})` : ''}`]
			: []),
		`GST ${(f.gstRateBp ?? 0) / 100}% · HSN ${f.hsn ?? ''}${hsnName ? ` (${hsnName})` : ''}`,
		...(f.description ? ['', clipText(f.description, 300)] : []),
		...(photos === null ? [] : ['', photos ? w.photos(photos) : w.noPhoto])
	];
	return lines.join('\n');
}

export function clipText(s: string, max: number): string {
	if (s.length <= max) return s;
	const cut = s.slice(0, max - 1);
	return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), max - 20))}…`;
}

/**
 * A button on a message. Its id says what it does, to which draft (or, for
 * stock, which variant) and sometimes with what: "cat:{draft}:{category}",
 * "stockadd:{variant}:{quantity}".
 */
export type WaButton = { id: string; title: string; lang?: string };
export const WA_BUTTON_ACTIONS = [
	'publish',
	'change',
	'cancel',
	'approve',
	'decline',
	'cat',
	'catnew',
	'catnone',
	'newproduct',
	'stockadd',
	'stockset',
	'stockless',
	'stockno',
	'menuadd',
	'menustock',
	'skipphoto',
	'stockitem',
	'stockvar',
	'stockmore',
	'stocksold',
	'stockcount',
	'stockwait'
] as const;
export type WaButtonAction = (typeof WA_BUTTON_ACTIONS)[number];
export const STOCK_ACTIONS = ['stockadd', 'stockset', 'stockless'] as const;
export type StockAction = (typeof STOCK_ACTIONS)[number];

const UUID_RE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

export function readButton(
	id: string
): { action: WaButtonAction; id: string; arg: string | null } | null {
	const m = new RegExp(`^([a-z]+):(${UUID_RE})(?::(${UUID_RE}|\\d{1,8}))?$`, 'i').exec(id);
	if (!m || !(WA_BUTTON_ACTIONS as readonly string[]).includes(m[1]!.toLowerCase())) return null;
	const action = m[1]!.toLowerCase() as WaButtonAction;
	const arg = m[3]?.toLowerCase() ?? null;
	// Each action takes its own kind of extra, or none.
	const wants =
		action === 'cat'
			? 'uuid'
			: (STOCK_ACTIONS as readonly string[]).includes(action) || action === 'stockwait'
				? 'n'
				: null;
	if (
		wants === 'uuid'
			? !arg || !new RegExp(`^${UUID_RE}$`).test(arg)
			: wants === 'n'
				? !arg || !/^\d+$/.test(arg)
				: arg
	)
		return null;
	return { action, id: m[2]!.toLowerCase(), arg };
}

/** Which button a typed reply means: "2" is the second, "yes" the first. */
export function pickButton(text: string, buttons: WaButton[]): WaButton | null {
	const t = text.trim();
	if (/^[1-9]$/.test(t)) return buttons[Number(t) - 1] ?? null;
	const cmd = command(t);
	if (cmd === 'yes') return buttons[0] ?? null;
	const action = (b: WaButton) => readButton(b.id)?.action;
	if (cmd === 'cancel')
		return (
			buttons.find((b) =>
				['cancel', 'stockno', 'stockwait', 'decline'].includes(action(b) ?? '')
			) ?? null
		);
	if (cmd === 'change') return buttons.find((b) => action(b) === 'change') ?? null;
	return null;
}

/** What a waiting "how many?" question was for: stockwait:{variant}:{1|2|3}. */
export const WAIT_CODES: Record<StockAction, string> = {
	stockadd: '1',
	stockless: '2',
	stockset: '3'
};
export const waitAction = (code: string | null): StockAction | null =>
	(Object.keys(WAIT_CODES) as StockAction[]).find((a) => WAIT_CODES[a] === code) ?? null;

/**
 * A reply that is only a number ("1,200", "₹ 180", "5 packets", "18%"),
 * read without the AI when a number was asked for. Null otherwise.
 */
export function plainNumber(text: string): number | null {
	const t = text
		.toLowerCase()
		.replace(
			/₹|\brs\b\.?|\binr\b|\brupees?\b|ரூபாய்|ரூ\.?|\bpcs\b|\bpieces?\b|\bpackets?\b|\bnos\b|\bpercent\b|%|\birukku\b|இருக்கு/g,
			''
		)
		.replace(/(\d),(?=\d)/g, '$1')
		.trim();
	return /^\d{1,9}(\.\d{1,2})?$/.test(t) ? Number(t) : null;
}

/** "hi", "vanakkam", "menu": show what the assistant can do, with no AI. */
export function greeting(text: string): WaLanguage | 'same' | null {
	const t = text
		.trim()
		.toLowerCase()
		.replace(/[.!\s]+$/u, '');
	if (['வணக்கம்', 'ஹலோ'].includes(t)) return 'ta';
	if (['vanakkam', 'vanakam'].includes(t)) return 'tanglish';
	if (['hi', 'hii', 'hello', 'hey', 'menu', 'start', 'help', 'options'].includes(t)) return 'same';
	return null;
}

/** The stock after a change, never below 0 or above the limit. */
export function stockAfter(action: StockAction, from: number, qty: number): number {
	const to = action === 'stockadd' ? from + qty : action === 'stockless' ? from - qty : qty;
	return Math.min(10_000_000, Math.max(0, to));
}

// ---------------------------------------------------------------------------
// What the AI read, and how it changes the product
// ---------------------------------------------------------------------------

export const WA_INTENTS = [
	'product',
	'stock',
	'yes',
	'change',
	'cancel',
	'other_product',
	'other'
] as const;
export type WaIntent = (typeof WA_INTENTS)[number];

/** What the AI read, before the server checks it. Numbers stay as written. */
export type WaReading = {
	intent: WaIntent;
	language: WaLanguage | null;
	heard: string;
	name: string;
	description: string;
	category: string;
	price: string;
	mrp: string;
	stock: string;
	hsn: string;
	gstPercent: string;
	tags: string[];
	seoTitle: string;
	seoDescription: string;
	/** A category idea when the merchant did not name one. */
	categoryGuess: string;
	/** The store product (its ref in the list sent) this is, if it is already there. */
	existing: string;
	/** The size, colour or other option the merchant named, for a product with several. */
	variant: string;
	/** For a stock change: add, remove or set, empty when not said. */
	stockMode: '' | 'add' | 'remove' | 'set';
	stockQty: string;
};

/** The AI's JSON, made safe to use. Null when it is not the shape asked for. */
export function parseReading(text: string): WaReading | null {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return null;
	}
	if (!raw || typeof raw !== 'object') return null;
	const r = raw as Record<string, unknown>;
	const s = (k: string, max: number) =>
		typeof r[k] === 'string' ? (r[k] as string).replace(/\s+/g, ' ').trim().slice(0, max) : '';
	const intent = (WA_INTENTS as readonly string[]).includes(r.intent as string)
		? (r.intent as WaIntent)
		: null;
	if (!intent) return null;
	return {
		intent,
		language: isWaLanguage(r.language) ? r.language : null,
		heard: s('heard', WA_TEXT_MAX),
		name: s('name', 120),
		description: typeof r.description === 'string' ? r.description.trim().slice(0, 2000) : '',
		category: s('category', 60),
		price: s('price', 20),
		mrp: s('mrp', 20),
		stock: s('stock', 20),
		hsn: s('hsn', 12).replace(/\s/g, ''),
		gstPercent: s('gstPercent', 10),
		tags: Array.isArray(r.tags)
			? r.tags
					.filter((t): t is string => typeof t === 'string')
					.map((t) => t.trim().slice(0, 30))
					.filter(Boolean)
					.slice(0, 5)
			: [],
		seoTitle: s('seoTitle', 70),
		seoDescription: s('seoDescription', 200),
		categoryGuess: s('categoryGuess', 60),
		existing: s('existing', 10),
		variant: s('variant', 80),
		stockMode: (['add', 'remove', 'set'] as const).find((m) => m === r.stockMode) ?? '',
		stockQty: s('stockQty', 20)
	};
}

/** "₹1,200", "Rs 1200" or "1200.50" as a number; null when it is not one. */
export function readAmount(s: string): number | null {
	const t = s.replace(/(\d),(?=\d)/g, '$1').replace(/[^\d.]/g, '');
	if (!/^\d+(\.\d{1,2})?$/.test(t)) return null;
	const n = Number(t);
	return Number.isFinite(n) ? n : null;
}

/** True when the merchant's words contain these digits on their own, like an HSN code. */
export const saidDigits = (words: string, digits: string) =>
	/^\d+$/.test(digits) && new RegExp(`(^|\\D)${digits}(?!\\d)`).test(words);

/**
 * The GST rate that follows from the HSN code, as the product form picks it:
 * clothing and footwear by the price of a piece, otherwise the rate the
 * store already uses for that code, otherwise the usual rate for the code.
 */
export function rateFor(
	hsn: string,
	pricePaise: number | null,
	includesGst: boolean,
	storeRates: Record<string, number>
): number | null {
	const sug = suggestGstRate(hsn, piecePaise(pricePaise ?? 0, includesGst));
	if (sug && /^6[1-4]/.test(hsn)) return sug.rateBp;
	return storeRates[hsn] ?? sug?.rateBp ?? null;
}

/**
 * A plain number typed as the answer to the one question being asked
 * (price, stock, HSN code or GST rate): applied with no AI. Null when the
 * question is not a number one, or the number does not fit it.
 */
export function numberAnswer(
	f: WaFields,
	text: string,
	c: { includesGst: boolean; storeRates: Record<string, number> }
): WaFields | null {
	const n = plainNumber(text);
	if (n === null) return null;
	const asked = missingFields(f)[0];
	const out: WaFields = { ...f, tags: [...f.tags] };
	const regst = () => {
		if (out.hsn && !out.gstSaid)
			out.gstRateBp = rateFor(out.hsn, out.pricePaise, c.includesGst, c.storeRates);
		return out;
	};
	if (asked === 'price') {
		if (n < 1) return null;
		out.pricePaise = Math.round(n * 100);
		if (out.mrpPaise !== null && out.mrpPaise <= out.pricePaise) out.mrpPaise = null;
		return regst();
	}
	if (asked === 'stock') {
		if (!Number.isInteger(n) || n > 10_000_000) return null;
		out.stock = n;
		return out;
	}
	if (asked === 'hsn') {
		const code = text.trim();
		if (!/^\d+$/.test(code) || hsnSacProblem(code)) return null;
		out.hsn = code;
		out.gstSaid = false;
		return regst();
	}
	if (asked === 'gst') {
		const bp = Math.round(n * 100);
		if (!isGstRate(bp)) return null;
		out.gstRateBp = bp;
		out.gstSaid = true;
		return out;
	}
	return null;
}

export type MergeContext = {
	/** Everything the merchant said about this product, typed or spoken. */
	words: string;
	categories: { id: string; name: string }[];
	/** HSN codes the AI may pick without the merchant saying them. */
	hsnChoices: string[];
	storeRates: Record<string, number>;
	includesGst: boolean;
};

/**
 * The product with what the AI read applied. Numbers the merchant did not
 * say are dropped, so a price or a stock count is never made up.
 */
export function mergeReading(f: WaFields, r: WaReading, c: MergeContext): WaFields {
	const out: WaFields = { ...f, tags: [...f.tags] };
	if (r.name.length >= 2) out.name = r.name;
	if (r.description) out.description = r.description;

	// Only a category the merchant named, in their own words: otherwise it is
	// a suggestion, and they choose from buttons.
	if (r.categoryGuess) out.categoryGuess = r.categoryGuess;
	const key = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
	// The answer to the category question counts in any language ("புடவை").
	const answering = !f.existing && missingFields(f)[0] === 'category';
	if (r.category && (answering || key(c.words).includes(key(r.category)))) {
		const hit = c.categories.find((x) => key(x.name) === key(r.category));
		out.categoryId = hit?.id ?? null;
		out.newCategory = hit ? null : r.category.charAt(0).toUpperCase() + r.category.slice(1);
		out.categoryChosen = true;
	} else if (r.category) out.categoryGuess = r.category;

	const price = readAmount(r.price);
	if (price !== null && price >= 1 && saidNumber(c.words, price))
		out.pricePaise = Math.round(price * 100);
	const mrp = readAmount(r.mrp);
	if (mrp !== null && mrp >= 1 && saidNumber(c.words, mrp)) out.mrpPaise = Math.round(mrp * 100);
	if (out.mrpPaise !== null && out.pricePaise !== null && out.mrpPaise <= out.pricePaise)
		out.mrpPaise = null;

	const stock = readAmount(r.stock);
	if (
		stock !== null &&
		Number.isInteger(stock) &&
		stock <= 10_000_000 &&
		saidNumber(c.words, stock)
	)
		out.stock = stock;

	if (
		r.hsn &&
		r.hsn !== f.hsn &&
		!hsnSacProblem(r.hsn) &&
		(c.hsnChoices.includes(r.hsn) || saidDigits(c.words, r.hsn))
	) {
		out.hsn = r.hsn;
		out.gstSaid = false;
	}

	const pct = readAmount(r.gstPercent);
	if (pct !== null && isGstRate(Math.round(pct * 100)) && saidRate(c.words, pct)) {
		out.gstRateBp = Math.round(pct * 100);
		out.gstSaid = true;
	}
	if (!out.gstSaid)
		out.gstRateBp = out.hsn ? rateFor(out.hsn, out.pricePaise, c.includesGst, c.storeRates) : null;

	if (r.tags.length) out.tags = r.tags;
	if (r.seoTitle) out.seoTitle = r.seoTitle;
	if (r.seoDescription) out.seoDescription = r.seoDescription;
	return out;
}

/** A language from the script alone, for messages the AI did not read. */
export const scriptLanguage = (text: string): WaLanguage | null =>
	/[\u0B80-\u0BFF]/.test(text) ? 'ta' : null;

/**
 * How long a WAV voice note plays, from its header; null when it is not a
 * plain PCM WAV file (what the chat page records).
 */
export function wavSeconds(b: Uint8Array): number | null {
	if (b.byteLength < 44) return null;
	const tag = (at: number) => String.fromCharCode(b[at]!, b[at + 1]!, b[at + 2]!, b[at + 3]!);
	if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;
	const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
	const byteRate = v.getUint32(28, true);
	if (!byteRate) return null;
	return (b.byteLength - 44) / byteRate;
}
