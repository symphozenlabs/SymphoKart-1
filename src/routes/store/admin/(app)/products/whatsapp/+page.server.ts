import { error, fail } from '@sveltejs/kit';
import { requireMerchant } from '$lib/server/identity/guards';
import { geminiReady } from '$lib/server/ai/gemini';
import { storageMode } from '$lib/server/storage/objects';
import { chatLines, waitingForOwner } from '$lib/server/communication/whatsapp/chat';
import { greet, receive, type WaIncoming } from '$lib/server/communication/whatsapp/assistant';
import { MAX_IMAGE_BYTES } from '$lib/commerce/images';
import { WA_AUDIO_MAX_BYTES, WA_TEXT_MAX } from '$lib/commerce/whatsapp';
import type { Actions, PageServerLoad } from './$types';

/** Reading a message with the AI can take a few tries (see gemini.ts). */
export const config = { maxDuration: 100 };

export const load: PageServerLoad = async ({ locals, depends }) => {
	const { store, user } = requireMerchant(locals);
	// A support visit is read-only and has no chat of its own.
	if (user.access === 'support')
		error(403, 'The WhatsApp chat is not shown during a support visit.');
	depends('app:whatsapp');
	let [lines, waiting] = await Promise.all([
		chatLines(store.id, user.id),
		user.access === 'owner' ? waitingForOwner(store.id) : Promise.resolve([])
	]);
	// The first visit opens with the assistant's hello and what it can do.
	if (!lines.length && user.access) {
		await greet({ storeId: store.id, userId: user.id, access: user.access });
		lines = await chatLines(store.id, user.id);
	}
	return {
		lines,
		waiting: waiting.map((w) => ({ ...w, at: w.at.toISOString() })),
		isOwner: user.access === 'owner',
		aiReady: geminiReady(),
		photosReady: storageMode() !== 'off',
		maxPhotoBytes: MAX_IMAGE_BYTES,
		maxTextLength: WA_TEXT_MAX
	};
};

async function send(locals: App.Locals, msg: WaIncoming) {
	const { store, user } = requireMerchant(locals);
	if (!user.access || user.access === 'support') error(403, 'You cannot send messages here.');
	await receive({ storeId: store.id, userId: user.id, access: user.access }, msg);
	return { sent: true };
}

async function fileBytes(form: FormData, name: string, max: number) {
	const file = form.get(name);
	if (!(file instanceof File) || !file.size) return null;
	if (file.size > max) return 'big' as const;
	return new Uint8Array(await file.arrayBuffer());
}

export const actions: Actions = {
	text: async ({ locals, request }) => {
		const text = String((await request.formData()).get('text') ?? '').trim();
		if (!text) return fail(400, { message: 'Type a message first.' });
		if (text.length > WA_TEXT_MAX)
			return fail(400, { message: `Keep a message under ${WA_TEXT_MAX} characters.` });
		return send(locals, { type: 'text', text });
	},

	photo: async ({ locals, request }) => {
		const bytes = await fileBytes(await request.formData(), 'photo', MAX_IMAGE_BYTES);
		if (!bytes) return fail(400, { message: 'Choose a photo.' });
		if (bytes === 'big') return fail(400, { message: 'Photos can be up to 4 MB.' });
		return send(locals, { type: 'image', bytes });
	},

	voice: async ({ locals, request }) => {
		const bytes = await fileBytes(await request.formData(), 'voice', WA_AUDIO_MAX_BYTES);
		if (!bytes) return fail(400, { message: 'The voice note was empty.' });
		if (bytes === 'big') return fail(400, { message: 'Voice notes can be up to 2 minutes.' });
		return send(locals, { type: 'audio', bytes });
	},

	button: async ({ locals, request }) => {
		const id = String((await request.formData()).get('id') ?? '');
		if (!id) return fail(400, { message: 'Nothing to do.' });
		return send(locals, { type: 'button', id });
	}
};
