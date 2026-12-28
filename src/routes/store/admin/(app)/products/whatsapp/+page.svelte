<script lang="ts">
	import { tick } from 'svelte';
	import { deserialize } from '$app/forms';
	import { invalidate } from '$app/navigation';
	import Alert from '$lib/components/Alert.svelte';
	import Button from '$lib/components/Button.svelte';
	import Icon from '$lib/components/Icon.svelte';
	import PageHeader from '$lib/components/PageHeader.svelte';
	import { ACCEPTED_IMAGE_TYPES } from '$lib/commerce/images';
	import { WA_AUDIO_MAX_SECONDS } from '$lib/commerce/whatsapp';

	let { data } = $props();

	type Pending = {
		key: number;
		kind: 'text' | 'image' | 'audio';
		body: string;
		url?: string;
		seconds?: number;
	};

	let pending = $state<Pending[]>([]);
	let busy = $state(0);
	let problem = $state('');
	let text = $state('');
	let tapped = $state<string[]>([]);
	let list: HTMLElement | undefined = $state();
	let fileInput: HTMLInputElement | undefined = $state();
	let nextKey = 0;

	// One message at a time, in the order they were sent, as on WhatsApp.
	let chain: Promise<void> = Promise.resolve();
	function enqueue(p: Pending, action: string, body: FormData) {
		pending.push(p);
		busy++;
		scrollDown(true);
		chain = chain.then(async () => {
			try {
				const res = await fetch(`?/${action}`, {
					method: 'POST',
					headers: { 'x-sveltekit-action': 'true' },
					body
				});
				const result = deserialize(await res.text());
				if (result.type === 'failure')
					problem = String(result.data?.message ?? 'That could not be sent.');
				else if (result.type === 'error')
					problem = 'That could not be sent. Please try again in a moment.';
			} catch {
				problem = 'Could not reach the server. Check your connection and try again.';
			}
			await invalidate('app:whatsapp');
			pending = pending.filter((x) => x.key !== p.key);
			if (p.url) URL.revokeObjectURL(p.url);
			busy--;
			scrollDown(true);
		});
	}

	function sendText() {
		const t = text.trim();
		if (!t) return;
		problem = '';
		const body = new FormData();
		body.set('text', t);
		enqueue({ key: nextKey++, kind: 'text', body: t }, 'text', body);
		text = '';
	}

	function onKey(e: KeyboardEvent) {
		if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
			e.preventDefault();
			sendText();
		}
	}

	function sendPhotos(files: FileList | null) {
		problem = '';
		for (const file of Array.from(files ?? [])) {
			if (!ACCEPTED_IMAGE_TYPES.split(',').includes(file.type)) {
				problem = 'Send photos as JPEG, PNG or WebP.';
				continue;
			}
			if (file.size > data.maxPhotoBytes) {
				problem = `${file.name} is over 4 MB. Send a smaller photo.`;
				continue;
			}
			const body = new FormData();
			body.set('photo', file);
			enqueue(
				{ key: nextKey++, kind: 'image', body: '', url: URL.createObjectURL(file) },
				'photo',
				body
			);
		}
		if (fileInput) fileInput.value = '';
	}

	function tap(id: string, title: string) {
		if (tapped.includes(id)) return;
		tapped.push(id);
		problem = '';
		const body = new FormData();
		body.set('id', id);
		enqueue({ key: nextKey++, kind: 'text', body: title }, 'button', body);
	}

	// ---------------------------------------------------------------------
	// Voice notes: recorded in the browser, sent as 16 kHz mono WAV
	// ---------------------------------------------------------------------

	let recording = $state(false);
	let recSeconds = $state(0);
	let recorder: MediaRecorder | null = null;
	let stream: MediaStream | null = null;
	let chunks: Blob[] = [];
	let timer: ReturnType<typeof setInterval> | undefined;
	let started = 0;

	async function startRecording() {
		problem = '';
		if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
			problem = 'This browser cannot record voice notes. Type the details instead.';
			return;
		}
		try {
			stream = await navigator.mediaDevices.getUserMedia({ audio: true });
		} catch {
			problem = 'Allow the microphone in your browser to record a voice note.';
			return;
		}
		chunks = [];
		recorder = new MediaRecorder(stream);
		recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
		recorder.start();
		started = Date.now();
		recSeconds = 0;
		recording = true;
		timer = setInterval(() => {
			recSeconds = Math.floor((Date.now() - started) / 1000);
			if (recSeconds >= WA_AUDIO_MAX_SECONDS) stopRecording(true);
		}, 250);
	}

	function stopRecording(send: boolean) {
		if (!recorder) return;
		clearInterval(timer);
		recording = false;
		const r = recorder;
		recorder = null;
		const seconds = (Date.now() - started) / 1000;
		r.onstop = async () => {
			stream?.getTracks().forEach((t) => t.stop());
			stream = null;
			if (!send) return;
			if (seconds < 1) {
				problem = 'Hold on a little longer: that voice note was too short.';
				return;
			}
			try {
				const wav = await toWav(new Blob(chunks, { type: r.mimeType }));
				const body = new FormData();
				body.set('voice', wav, 'voice.wav');
				enqueue(
					{ key: nextKey++, kind: 'audio', body: '', seconds: Math.round(seconds) },
					'voice',
					body
				);
			} catch {
				problem = 'That voice note could not be read. Please record it again.';
			}
		};
		r.stop();
	}

	async function toWav(blob: Blob): Promise<Blob> {
		const ctx = new AudioContext();
		const decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
		await ctx.close();
		const rate = 16000;
		const off = new OfflineAudioContext(1, Math.max(1, Math.ceil(decoded.duration * rate)), rate);
		const src = off.createBufferSource();
		src.buffer = decoded;
		src.connect(off.destination);
		src.start();
		const samples = (await off.startRendering()).getChannelData(0);

		const out = new DataView(new ArrayBuffer(44 + samples.length * 2));
		const tag = (at: number, s: string) =>
			[...s].forEach((c, i) => out.setUint8(at + i, c.charCodeAt(0)));
		tag(0, 'RIFF');
		out.setUint32(4, 36 + samples.length * 2, true);
		tag(8, 'WAVE');
		tag(12, 'fmt ');
		out.setUint32(16, 16, true);
		out.setUint16(20, 1, true); // PCM
		out.setUint16(22, 1, true); // mono
		out.setUint32(24, rate, true);
		out.setUint32(28, rate * 2, true);
		out.setUint16(32, 2, true);
		out.setUint16(34, 16, true);
		tag(36, 'data');
		out.setUint32(40, samples.length * 2, true);
		samples.forEach((s, i) => {
			const v = Math.max(-1, Math.min(1, s));
			out.setInt16(44 + i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true);
		});
		return new Blob([out.buffer], { type: 'audio/wav' });
	}

	$effect(() => () => {
		clearInterval(timer);
		stream?.getTracks().forEach((t) => t.stop());
	});

	// ---------------------------------------------------------------------
	// Keeping up: new replies (an owner's approval) show without a reload
	// ---------------------------------------------------------------------

	$effect(() => {
		const every = setInterval(() => {
			if (document.visibilityState === 'visible' && !busy) invalidate('app:whatsapp');
		}, 4000);
		return () => clearInterval(every);
	});

	async function scrollDown(force = false) {
		const el = list;
		if (!el) return;
		const near = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
		await tick();
		if (force || near) el.scrollTo({ top: el.scrollHeight });
	}
	let seen = 0;
	$effect(() => {
		const n = data.lines.length;
		if (n !== seen) scrollDown(seen === 0);
		seen = n;
	});

	// ---------------------------------------------------------------------
	// Showing messages
	// ---------------------------------------------------------------------

	/** WhatsApp's *bold*, without trusting any HTML. */
	const pieces = (s: string) =>
		s
			.split(/(\*[^*\n]+\*)/g)
			.map((p) =>
				/^\*[^*\n]+\*$/.test(p) ? { bold: true, text: p.slice(1, -1) } : { bold: false, text: p }
			);
	const time = (iso: string) =>
		new Date(iso).toLocaleTimeString('en-IN', {
			hour: 'numeric',
			minute: '2-digit',
			timeZone: 'Asia/Kolkata'
		});
	const clock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

	const examples = [
		'Red cotton saree, price 1200, MRP 1500, 5 in stock',
		'சிவப்பு காட்டன் சேலை, விலை 1200, 5 இருக்கு',
		'Red cotton saree, vilai 1200, stock la 5 irukku',
		'Red cotton saree 10 more came',
		'Red saree 2 sold aachu'
	];
</script>

<svelte:head><title>WhatsApp · {data.store.name}</title></svelte:head>

<div class="mx-auto max-w-6xl space-y-6">
	<PageHeader
		title="Add products by WhatsApp"
		description="Send a photo and say what it is, in English, Tamil or Thanglish. The assistant writes the listing, asks for anything missing and puts it in your store when you say yes."
	/>

	<div class="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
		<section
			class="flex h-[calc(100dvh-22rem)] min-h-[26rem] flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-sm"
			aria-label="Chat with the SymphoKart assistant"
		>
			<header class="flex items-center gap-3 border-b border-line px-4 py-3">
				<span class="grid size-9 place-items-center rounded-full bg-brand text-white">
					<Icon name="smart_toy" size={20} />
				</span>
				<div class="min-w-0 flex-1">
					<p class="text-sm font-semibold text-ink">SymphoKart assistant</p>
					<p class="text-meta text-ink-mute">
						{busy ? 'typing…' : 'Test chat: works the same on WhatsApp later'}
					</p>
				</div>
			</header>

			<div
				bind:this={list}
				class="flex-1 space-y-2 overflow-y-auto bg-canvas px-3 py-4 sm:px-5"
				aria-live="polite"
			>
				{#if !data.lines.length && !pending.length}
					<div class="mx-auto max-w-sm py-10 text-center">
						<Icon name="add_photo_alternate" size={36} class="text-ink-faint" />
						<p class="mt-3 text-sm font-medium text-ink">Start with a photo of the product</p>
						<p class="mt-1 text-ui text-ink-mute">
							Then type or say its name, price and how many you have.
						</p>
					</div>
				{/if}

				{#each data.lines as m (m.id)}
					<div class="flex {m.direction === 'in' ? 'justify-end' : 'justify-start'}">
						<div class="max-w-[85%] sm:max-w-[70%]">
							<div
								class="rounded-2xl px-3 py-2 text-nav shadow-sm {m.direction === 'in'
									? 'rounded-br-md bg-brand-soft text-ink'
									: 'rounded-bl-md border border-line bg-surface text-ink'}"
							>
								{#if m.kind === 'image'}
									{#if m.url}
										<img
											src={m.url}
											alt="Product"
											loading="lazy"
											class="max-h-72 w-auto max-w-full rounded-xl bg-surface-2 object-contain"
										/>
									{:else}
										<p class="flex items-center gap-1.5 text-ui text-ink-mute">
											<Icon name="hide_image" size={16} /> Photo removed
										</p>
									{/if}
								{:else if m.kind === 'audio'}
									<p class="flex items-center gap-1.5 text-ui font-medium">
										<Icon name="mic" size={16} class="text-brand" />
										Voice note · {clock(m.durationSec ?? 0)}
									</p>
									{#if m.body}
										<p class="mt-1 text-ui whitespace-pre-wrap text-ink-soft italic">“{m.body}”</p>
									{/if}
								{:else}
									<p class="wrap-anywhere whitespace-pre-wrap">
										{#each pieces(m.body) as p, i (i)}{#if p.bold}<strong class="font-semibold">
													{p.text}
												</strong>{:else}{p.text}{/if}{/each}
									</p>
								{/if}
								<p class="mt-1 text-right font-mono text-2xs text-ink-mute">{time(m.at)}</p>
							</div>
							{#if m.buttons.length}
								<div class="mt-1.5 flex flex-wrap gap-1.5">
									{#each m.buttons as b (b.id)}
										<button
											type="button"
											class="interactive rounded-xl border border-line bg-surface px-3 py-1.5 text-ui font-semibold text-brand-ink hover:border-line-2 hover:bg-surface-2 disabled:opacity-50"
											disabled={tapped.includes(b.id)}
											onclick={() => tap(b.id, b.title)}
										>
											{b.title}
										</button>
									{/each}
								</div>
							{/if}
						</div>
					</div>
				{/each}

				{#each pending as p (p.key)}
					<div class="flex justify-end">
						<div
							class="max-w-[85%] rounded-2xl rounded-br-md bg-brand-soft px-3 py-2 text-nav text-ink opacity-70 shadow-sm sm:max-w-[70%]"
						>
							{#if p.kind === 'image' && p.url}
								<img
									src={p.url}
									alt="Sending"
									class="max-h-72 w-auto max-w-full rounded-xl object-contain"
								/>
							{:else if p.kind === 'audio'}
								<p class="flex items-center gap-1.5 text-ui font-medium">
									<Icon name="mic" size={16} class="text-brand" />
									Voice note · {clock(p.seconds ?? 0)}
								</p>
							{:else}
								<p class="wrap-anywhere whitespace-pre-wrap">{p.body}</p>
							{/if}
							<p class="mt-1 flex items-center justify-end gap-1 text-2xs text-ink-mute">
								<Icon name="schedule" size={12} /> Sending
							</p>
						</div>
					</div>
				{/each}

				{#if busy}
					<div class="flex justify-start">
						<div
							class="flex items-center gap-1 rounded-2xl rounded-bl-md border border-line bg-surface px-3 py-3"
							aria-label="The assistant is typing"
						>
							{#each [0, 1, 2] as i (i)}
								<span
									class="size-1.5 animate-pulse rounded-full bg-ink-faint"
									style="animation-delay: {i * 160}ms"
								></span>
							{/each}
						</div>
					</div>
				{/if}
			</div>

			{#if problem}
				<div class="border-t border-line px-3 pt-3 sm:px-4">
					<Alert tone="danger">{problem}</Alert>
				</div>
			{/if}

			<div class="flex items-end gap-2 border-t border-line px-3 py-3 sm:px-4">
				{#if recording}
					<button
						type="button"
						class="interactive grid size-10 shrink-0 place-items-center rounded-xl text-ink-soft hover:bg-surface-2 hover:text-ink"
						aria-label="Cancel voice note"
						title="Cancel voice note"
						onclick={() => stopRecording(false)}
					>
						<Icon name="delete" size={20} />
					</button>
					<div
						class="flex h-10 flex-1 items-center gap-2 rounded-xl border border-line-2 bg-surface px-3 text-ui text-ink"
						role="status"
					>
						<span class="relative flex size-2.5">
							<span
								class="absolute inline-flex size-full animate-ping rounded-full bg-danger opacity-60"
							></span>
							<span class="relative inline-flex size-2.5 rounded-full bg-danger"></span>
						</span>
						Recording {clock(recSeconds)} / {clock(WA_AUDIO_MAX_SECONDS)}
					</div>
					<Button
						icon="send"
						aria-label="Send voice note"
						title="Send voice note"
						class="size-10 shrink-0 !px-0"
						onclick={() => stopRecording(true)}
					/>
				{:else}
					<input
						bind:this={fileInput}
						type="file"
						accept={ACCEPTED_IMAGE_TYPES}
						multiple
						class="sr-only"
						id="wa-photo"
						onchange={(e) => sendPhotos(e.currentTarget.files)}
					/>
					<button
						type="button"
						class="interactive grid size-10 shrink-0 place-items-center rounded-xl text-ink-soft hover:bg-surface-2 hover:text-ink disabled:opacity-50"
						aria-label="Send photos"
						title={data.photosReady ? 'Send photos' : 'Photo uploads are not set up'}
						disabled={!data.photosReady}
						onclick={() => fileInput?.click()}
					>
						<Icon name="add_photo_alternate" size={22} />
					</button>
					<label for="wa-text" class="sr-only">Message</label>
					<textarea
						id="wa-text"
						bind:value={text}
						onkeydown={onKey}
						rows="1"
						maxlength={data.maxTextLength}
						placeholder="Type a message"
						class="field-sizing-content max-h-32 min-h-10 flex-1 resize-none rounded-xl border-line-2 bg-surface px-3 py-2 text-nav text-ink placeholder:text-ink-faint focus:border-brand focus:ring-3 focus:ring-brand/18"
					></textarea>
					{#if text.trim()}
						<Button
							icon="send"
							aria-label="Send"
							title="Send"
							class="size-10 shrink-0 !px-0"
							onclick={sendText}
						/>
					{:else}
						<Button
							icon="mic"
							variant="secondary"
							aria-label="Record a voice note"
							title="Record a voice note"
							class="size-10 shrink-0 !px-0"
							onclick={startRecording}
						/>
					{/if}
				{/if}
			</div>
		</section>

		<aside class="space-y-4">
			{#if !data.aiReady}
				<Alert tone="warning">
					The AI is not switched on for SymphoKart yet, so the assistant cannot read messages. Add
					products from All products for now.
				</Alert>
			{/if}

			{#if data.isOwner && data.waiting.length}
				<div class="rounded-2xl border border-warning/40 bg-surface p-5 shadow-sm">
					<h2 class="flex items-center gap-2 text-sm font-semibold text-ink">
						<Icon name="pending_actions" size={18} class="text-warn-ink" />
						Waiting for your approval
					</h2>
					<ul class="mt-3 divide-y divide-line">
						{#each data.waiting as w (w.draftId)}
							<li class="flex items-center justify-between gap-3 py-2.5">
								<div class="min-w-0">
									<p class="truncate text-ui font-medium text-ink" title={w.name}>{w.name}</p>
									<p class="text-meta text-ink-mute">Added by {w.by || 'staff'}</p>
								</div>
								<Button href="/admin/products/{w.productId}" size="sm" variant="secondary">
									Review
								</Button>
							</li>
						{/each}
					</ul>
				</div>
			{/if}

			<div class="rounded-2xl border border-line bg-surface p-5 shadow-sm">
				<h2 class="text-sm font-semibold text-ink">How it works</h2>
				<ol class="mt-3 space-y-3 text-ui text-ink-soft">
					<li class="flex gap-2.5">
						<span
							class="grid size-5 shrink-0 place-items-center rounded-full bg-brand-soft text-meta font-semibold text-brand-ink"
						>
							1
						</span>
						Send one or more photos of the product.
					</li>
					<li class="flex gap-2.5">
						<span
							class="grid size-5 shrink-0 place-items-center rounded-full bg-brand-soft text-meta font-semibold text-brand-ink"
						>
							2
						</span>
						Type or say its name, price and how many you have.
					</li>
					<li class="flex gap-2.5">
						<span
							class="grid size-5 shrink-0 place-items-center rounded-full bg-brand-soft text-meta font-semibold text-brand-ink"
						>
							3
						</span>
						Answer anything the assistant asks, and choose the category. It never guesses a price or stock.
					</li>
					<li class="flex gap-2.5">
						<span
							class="grid size-5 shrink-0 place-items-center rounded-full bg-brand-soft text-meta font-semibold text-brand-ink"
						>
							4
						</span>
						{#if data.isOwner}
							Check the preview and reply 1. It goes on sale at once.
						{:else}
							Check the preview and reply 1. The store owner approves it before it goes on sale.
						{/if}
					</li>
				</ol>
			</div>

			<div class="rounded-2xl border border-line bg-surface p-5 shadow-sm">
				<h2 class="text-sm font-semibold text-ink">Try saying</h2>
				<ul class="mt-3 space-y-2">
					{#each examples as e (e)}
						<li>
							<button
								type="button"
								class="interactive w-full rounded-xl border border-line bg-surface-2 px-3 py-2 text-left text-ui text-ink-soft hover:border-line-2 hover:text-ink"
								onclick={() => (text = e)}
							>
								{e}
							</button>
						</li>
					{/each}
				</ul>
				<p class="mt-3 text-meta text-ink-mute">
					Reply with a button's number, or tap it. A product already in the store is added to its
					stock, and stock changes by chat apply when you tap. The listing is always written in
					English.
				</p>
			</div>
		</aside>
	</div>
</div>
