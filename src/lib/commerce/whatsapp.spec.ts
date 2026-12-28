import { describe, expect, it } from 'vitest';
import {
	askText,
	command,
	emptyFields,
	mergeReading,
	missingFields,
	parseReading,
	previewText,
	rateFor,
	readAmount,
	readButton,
	saidDigits,
	saidNumber,
	saidRate,
	scriptLanguage,
	skuFor,
	wavSeconds,
	WORDS,
	type MergeContext,
	type WaReading
} from './whatsapp';

const reading = (over: Partial<WaReading> = {}): WaReading => ({
	intent: 'product',
	language: 'en',
	heard: '',
	name: '',
	description: '',
	category: '',
	price: '',
	mrp: '',
	stock: '',
	hsn: '',
	gstPercent: '',
	tags: [],
	seoTitle: '',
	seoDescription: '',
	...over
});

const ctx = (words: string, over: Partial<MergeContext> = {}): MergeContext => ({
	words,
	categories: [{ id: 'c1', name: 'Sarees' }],
	hsnChoices: ['5208'],
	storeRates: {},
	includesGst: true,
	...over
});

describe('numbers the merchant said', () => {
	it('finds a number with or without commas', () => {
		expect(saidNumber('price 1,200 rupees', 1200)).toBe(true);
		expect(saidNumber('vilai 1200', 1200)).toBe(true);
		expect(saidNumber('₹1200.00', 1200)).toBe(true);
	});
	it('does not match part of another number', () => {
		expect(saidNumber('price 1200', 120)).toBe(false);
		expect(saidNumber('15 pieces', 5)).toBe(false);
		expect(saidNumber('12.5', 12)).toBe(false);
	});
	it('reads amounts', () => {
		expect(readAmount('₹1,200')).toBe(1200);
		expect(readAmount('Rs 99.50')).toBe(99.5);
		expect(readAmount('')).toBeNull();
		expect(readAmount('about a thousand')).toBeNull();
	});
	it('finds a GST rate only when it is said as a rate', () => {
		expect(saidRate('gst 18', 18)).toBe(true);
		expect(saidRate('18% GST', 18)).toBe(true);
		expect(saidRate('GST: 2.5', 2.5)).toBe(true);
		expect(saidRate('18 சதவீதம்', 18)).toBe(true);
		expect(saidRate('5 irukku', 5)).toBe(false);
		expect(saidRate('gst 18', 1)).toBe(false);
	});
	it('finds HSN digits on their own', () => {
		expect(saidDigits('hsn 5208 da', '5208')).toBe(true);
		expect(saidDigits('52081', '5208')).toBe(false);
	});
});

describe('commands', () => {
	it('understands replies in three languages', () => {
		expect(command('1')).toBe('yes');
		expect(command('Yes!')).toBe('yes');
		expect(command('சரி')).toBe('yes');
		expect(command('podu')).toBe('yes');
		expect(command('2')).toBe('change');
		expect(command('maathu')).toBe('change');
		expect(command('3')).toBe('cancel');
		expect(command('venda')).toBe('cancel');
		expect(command('வேண்டாம்')).toBe('cancel');
		expect(command('red saree 1200')).toBeNull();
	});
	it('reads button ids', () => {
		const id = '0f6c1a1e-6d55-4a59-9a43-8f0b3a1c2d3e';
		expect(readButton(`publish:${id}`)).toEqual({ action: 'publish', draftId: id });
		expect(readButton(`approve:${id}`)?.action).toBe('approve');
		expect(readButton('publish:nope')).toBeNull();
		expect(readButton(`delete:${id}`)).toBeNull();
	});
	it('spots Tamil script', () => {
		expect(scriptLanguage('சேலை 1200')).toBe('ta');
		expect(scriptLanguage('saree 1200')).toBeNull();
	});
});

describe('missing details', () => {
	it('asks for everything on an empty product', () => {
		expect(missingFields(emptyFields())).toEqual(['name', 'price', 'stock', 'hsn']);
	});
	it('asks for the GST rate only once the HSN code is known', () => {
		const f = { ...emptyFields(), name: 'Tea', pricePaise: 10000, stock: 3, hsn: '9999' };
		expect(missingFields(f)).toEqual(['hsn']);
		expect(missingFields({ ...f, hsn: '0902' })).toEqual(['gst']);
		expect(missingFields({ ...f, hsn: '0902', gstRateBp: 500 })).toEqual([]);
	});
	it('asks one question plainly and several as a list', () => {
		expect(askText('en', ['price'])).toBe(WORDS.en.q.price);
		expect(askText('ta', ['price', 'stock']).split('\n')).toHaveLength(3);
	});
});

describe('merging what the AI read', () => {
	it('never takes a price or stock the merchant did not say', () => {
		const f = mergeReading(
			emptyFields(),
			reading({ name: 'Red cotton saree', price: '1499', stock: '10' }),
			ctx('red saree')
		);
		expect(f.name).toBe('Red cotton saree');
		expect(f.pricePaise).toBeNull();
		expect(f.stock).toBeNull();
	});
	it('takes numbers the merchant said, typed or spoken', () => {
		const f = mergeReading(
			emptyFields(),
			reading({ name: 'Red cotton saree', price: '1200', mrp: '1500', stock: '5' }),
			ctx('சிவப்பு சேலை விலை 1200 MRP 1500, 5 இருக்கு')
		);
		expect(f.pricePaise).toBe(120000);
		expect(f.mrpPaise).toBe(150000);
		expect(f.stock).toBe(5);
	});
	it('drops an MRP that is not above the price', () => {
		const f = mergeReading(
			emptyFields(),
			reading({ price: '1200', mrp: '1000' }),
			ctx('1200 1000')
		);
		expect(f.mrpPaise).toBeNull();
	});
	it('keeps earlier details when a message changes one thing', () => {
		const before = { ...emptyFields(), name: 'Tea', pricePaise: 20000, stock: 4 };
		const f = mergeReading(before, reading({ price: '250' }), ctx('price 250'));
		expect(f).toMatchObject({ name: 'Tea', pricePaise: 25000, stock: 4 });
	});
	it('matches an existing category, else suggests a new one', () => {
		expect(mergeReading(emptyFields(), reading({ category: 'sarees' }), ctx('')).categoryId).toBe(
			'c1'
		);
		const f = mergeReading(emptyFields(), reading({ category: 'Kurtis' }), ctx(''));
		expect(f).toMatchObject({ categoryId: null, newCategory: 'Kurtis' });
	});
	it('takes an HSN code from the list or the merchant, never one made up', () => {
		expect(mergeReading(emptyFields(), reading({ hsn: '5208' }), ctx('')).hsn).toBe('5208');
		expect(mergeReading(emptyFields(), reading({ hsn: '6302' }), ctx('')).hsn).toBeNull();
		expect(mergeReading(emptyFields(), reading({ hsn: '6302' }), ctx('hsn 6302')).hsn).toBe('6302');
	});
	it('fills GST from the code, the store, or the merchant', () => {
		const tea = mergeReading(emptyFields(), reading({ hsn: '0902' }), ctx('0902'));
		expect(tea.gstRateBp).toBe(500);
		const store = mergeReading(
			emptyFields(),
			reading({ hsn: '0902' }),
			ctx('0902', { storeRates: { '0902': 1200 } })
		);
		expect(store.gstRateBp).toBe(1200);
		const said = mergeReading(
			emptyFields(),
			reading({ hsn: '0902', gstPercent: '18' }),
			ctx('0902 gst 18')
		);
		expect(said).toMatchObject({ gstRateBp: 1800, gstSaid: true });
		// The stock count is not a GST rate.
		const stock = mergeReading(
			emptyFields(),
			reading({ hsn: '0902', gstPercent: '18', stock: '18' }),
			ctx('0902, 18 irukku')
		);
		expect(stock).toMatchObject({ gstRateBp: 500, gstSaid: false, stock: 18 });
	});
	it('follows the price for clothing', () => {
		expect(rateFor('6204', 200000, true, {})).toBe(500);
		expect(rateFor('6204', 300000, true, {})).toBe(1800);
		// The store's own rate does not override the clothing rule…
		expect(rateFor('6204', 300000, true, { '6204': 500 })).toBe(1800);
		// …but does for other codes.
		expect(rateFor('1905', 10000, true, { '1905': 0 })).toBe(0);
	});
});

describe('the AI answer', () => {
	it('is refused when it is not the shape asked for', () => {
		expect(parseReading('not json')).toBeNull();
		expect(parseReading('{"intent":"hack"}')).toBeNull();
	});
	it('is cleaned and clipped', () => {
		const r = parseReading(
			JSON.stringify({
				intent: 'product',
				language: 'tanglish',
				name: '  Red   saree ',
				tags: ['a', 1, 'b', 'c', 'd', 'e', 'f'],
				hsn: '52 08'
			})
		);
		expect(r).toMatchObject({ language: 'tanglish', name: 'Red saree', hsn: '5208', price: '' });
		expect(r?.tags).toEqual(['a', 'b', 'c', 'd', 'e']);
	});
});

describe('the rest', () => {
	it('makes a SKU from the name', () => {
		expect(skuFor('Red cotton saree')).toBe('RED-COTTON-SAREE');
		expect(skuFor('சேலை')).toBe('ITEM');
		expect(skuFor('a'.repeat(60)).length).toBeLessThanOrEqual(64);
	});
	it('reads how long a WAV file plays', () => {
		const b = new Uint8Array(44 + 32000 * 3);
		b.set(
			[...'RIFF'].map((c) => c.charCodeAt(0)),
			0
		);
		b.set(
			[...'WAVE'].map((c) => c.charCodeAt(0)),
			8
		);
		new DataView(b.buffer).setUint32(28, 32000, true);
		expect(wavSeconds(b)).toBe(3);
		expect(wavSeconds(new Uint8Array(100))).toBeNull();
	});
	it('previews the product', () => {
		const f = {
			...emptyFields(),
			name: 'Red cotton saree',
			pricePaise: 120000,
			mrpPaise: 150000,
			stock: 5,
			hsn: '5208',
			gstRateBp: 500
		};
		const text = previewText('en', f, 'Sarees', 2);
		expect(text).toContain('*Red cotton saree*');
		expect(text).toContain('₹1,200 · MRP ₹1,500');
		expect(text).toContain('5 in stock');
		expect(text).toContain('GST 5%');
		expect(text).toContain('2 photos');
	});
});
