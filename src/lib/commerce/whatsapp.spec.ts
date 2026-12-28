import { describe, expect, it } from 'vitest';
import {
	askText,
	command,
	emptyFields,
	greeting,
	mergeReading,
	missingFields,
	numberAnswer,
	parseReading,
	plainNumber,
	pickButton,
	previewText,
	rateFor,
	readAmount,
	readButton,
	saidDigits,
	saidNumber,
	saidRate,
	scriptLanguage,
	skuFor,
	stockAfter,
	waitAction,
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
	categoryGuess: '',
	existing: '',
	variant: '',
	stockMode: '',
	stockQty: '',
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
		expect(readButton(`publish:${id}`)).toEqual({ action: 'publish', id, arg: null });
		expect(readButton(`approve:${id}`)?.action).toBe('approve');
		expect(readButton('publish:nope')).toBeNull();
		expect(readButton(`delete:${id}`)).toBeNull();
	});
	it('reads buttons that carry a category or a quantity, and only those', () => {
		const id = '0f6c1a1e-6d55-4a59-9a43-8f0b3a1c2d3e';
		const cat = '1b2c3d4e-5f60-4a71-8b92-a3b4c5d6e7f8';
		expect(readButton(`cat:${id}:${cat}`)).toEqual({ action: 'cat', id, arg: cat });
		expect(readButton(`cat:${id}`)).toBeNull();
		expect(readButton(`cat:${id}:12`)).toBeNull();
		expect(readButton(`stockadd:${id}:12`)).toEqual({ action: 'stockadd', id, arg: '12' });
		expect(readButton(`stockset:${id}`)).toBeNull();
		expect(readButton(`stockless:${id}:${cat}`)).toBeNull();
		expect(readButton(`publish:${id}:5`)).toBeNull();
		expect(readButton(`stockno:${id}`)?.action).toBe('stockno');
	});
	it('picks a button from a typed reply', () => {
		const id = '0f6c1a1e-6d55-4a59-9a43-8f0b3a1c2d3e';
		const buttons = [
			{ id: `stockadd:${id}:5`, title: 'Add 5 → 12' },
			{ id: `stockset:${id}:5`, title: 'Set to 5' },
			{ id: `stockno:${id}`, title: 'No change' }
		];
		expect(pickButton('2', buttons)?.title).toBe('Set to 5');
		expect(pickButton('yes', buttons)?.title).toBe('Add 5 → 12');
		expect(pickButton('வேண்டாம்', buttons)?.title).toBe('No change');
		expect(pickButton('4', buttons)).toBeNull();
		expect(pickButton('red saree', buttons)).toBeNull();
		expect(pickButton('change', buttons)).toBeNull();
	});
	it('works out the stock after a change, never below 0', () => {
		expect(stockAfter('stockadd', 7, 5)).toBe(12);
		expect(stockAfter('stockset', 7, 5)).toBe(5);
		expect(stockAfter('stockless', 3, 5)).toBe(0);
		expect(stockAfter('stockadd', 9_999_999, 5)).toBe(10_000_000);
	});
	it('spots Tamil script', () => {
		expect(scriptLanguage('சேலை 1200')).toBe('ta');
		expect(scriptLanguage('saree 1200')).toBeNull();
	});
});

describe('missing details', () => {
	it('asks for everything on an empty product', () => {
		expect(missingFields(emptyFields())).toEqual(['name', 'price', 'stock', 'category', 'hsn']);
	});
	it('asks for the category until the merchant chose one, or none', () => {
		const f = { ...emptyFields(), name: 'Tea', pricePaise: 10000, stock: 3, hsn: '0902' };
		expect(missingFields({ ...f, gstRateBp: 500 })).toEqual(['category']);
		expect(missingFields({ ...f, gstRateBp: 500, categoryChosen: true })).toEqual([]);
	});
	it('only asks how many for a product already in the store', () => {
		const existing = { productId: 'p1', name: 'Tea', variantId: null };
		expect(missingFields({ ...emptyFields(), existing })).toEqual(['stock']);
		expect(missingFields({ ...emptyFields(), existing, stock: 4 })).toEqual([]);
	});
	it('asks for the GST rate only once the HSN code is known', () => {
		const f = {
			...emptyFields(),
			name: 'Tea',
			pricePaise: 10000,
			stock: 3,
			hsn: '9999',
			categoryChosen: true
		};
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
		expect(
			mergeReading(emptyFields(), reading({ category: 'sarees' }), ctx('put it in sarees'))
				.categoryId
		).toBe('c1');
		const f = mergeReading(emptyFields(), reading({ category: 'Kurtis' }), ctx('kurtis section'));
		expect(f).toMatchObject({ categoryId: null, newCategory: 'Kurtis', categoryChosen: true });
	});
	it('takes a category the merchant did not say only as a suggestion', () => {
		const f = mergeReading(emptyFields(), reading({ category: 'Tea' }), ctx('assam 250g pack'));
		expect(f).toMatchObject({ categoryId: null, newCategory: null, categoryGuess: 'Tea' });
		const g = mergeReading(emptyFields(), reading({ category: 'Sarees' }), ctx('red saree'));
		expect(g.categoryChosen).toBeFalsy();
	});
	it('takes the answer to the category question in any language', () => {
		const asked = { ...emptyFields(), name: 'Saree', pricePaise: 120000, stock: 4 };
		const f = mergeReading(asked, reading({ category: 'Sarees' }), ctx('புடவை'));
		expect(f).toMatchObject({ categoryId: 'c1', categoryChosen: true });
	});
	it('keeps the AI category idea apart: only the merchant chooses', () => {
		const f = mergeReading(emptyFields(), reading({ categoryGuess: 'Sarees' }), ctx(''));
		expect(f).toMatchObject({ categoryId: null, newCategory: null, categoryGuess: 'Sarees' });
		expect(f.categoryChosen).toBeFalsy();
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

describe('question and answer', () => {
	const c = { includesGst: true, storeRates: {} };
	const named = { ...emptyFields(), name: 'Assam tea' };
	it('reads a number typed on its own', () => {
		expect(plainNumber('1,200')).toBe(1200);
		expect(plainNumber('₹ 180')).toBe(180);
		expect(plainNumber('Rs. 99.50')).toBe(99.5);
		expect(plainNumber('5 packets')).toBe(5);
		expect(plainNumber('18%')).toBe(18);
		expect(plainNumber('5 இருக்கு')).toBe(5);
		expect(plainNumber('red saree 5')).toBeNull();
		expect(plainNumber('five')).toBeNull();
	});
	it('answers the one question being asked', () => {
		const priced = numberAnswer(named, '180', c);
		expect(priced?.pricePaise).toBe(18000);
		const stocked = numberAnswer(priced!, '20', c);
		expect(stocked?.stock).toBe(20);
		const chosen = { ...stocked!, categoryChosen: true };
		const coded = numberAnswer(chosen, '0902', c);
		expect(coded).toMatchObject({ hsn: '0902', gstRateBp: 500 });
	});
	it('does not take a number for a question that is not a number', () => {
		expect(numberAnswer(emptyFields(), '5', c)).toBeNull();
		const atCategory = { ...named, pricePaise: 18000, stock: 3 };
		expect(numberAnswer(atCategory, '2', c)).toBeNull();
		expect(numberAnswer({ ...named, pricePaise: 18000 }, '2.5', c)).toBeNull();
	});
	it('takes a GST rate only when it is a real rate', () => {
		const f = { ...named, pricePaise: 18000, stock: 3, categoryChosen: true, hsn: '0902' };
		expect(missingFields(f)).toEqual(['gst']);
		expect(numberAnswer(f, '12%', c)).toMatchObject({ gstRateBp: 1200, gstSaid: true });
		expect(numberAnswer(f, '7', c)).toBeNull();
	});
	it('knows greetings in three languages', () => {
		expect(greeting('Hi!')).toBe('same');
		expect(greeting('menu')).toBe('same');
		expect(greeting('vanakkam')).toBe('tanglish');
		expect(greeting('வணக்கம்')).toBe('ta');
		expect(greeting('hi, red saree 1200')).toBeNull();
	});
	it('reads a waiting "how many?" question', () => {
		const id = '0f6c1a1e-6d55-4a59-9a43-8f0b3a1c2d3e';
		expect(readButton(`stockwait:${id}:1`)?.arg).toBe('1');
		expect(readButton(`stockwait:${id}`)).toBeNull();
		expect(waitAction('1')).toBe('stockadd');
		expect(waitAction('2')).toBe('stockless');
		expect(waitAction('3')).toBe('stockset');
		expect(waitAction('9')).toBeNull();
		expect(readButton(`menuadd:${id}`)?.action).toBe('menuadd');
		expect(readButton(`menuadd:${id}:1`)).toBeNull();
	});
});
