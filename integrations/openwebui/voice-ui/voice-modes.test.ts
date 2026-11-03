import { afterEach, describe, expect, it } from 'vitest';
import { get } from 'svelte/store';
import { compile } from 'svelte/compiler';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const source = process.env.OPENWEBUI_SOURCE!;
const modulePath = resolve(source, 'src/lib/stores/voiceMode.ts');
const componentPath = resolve(source, 'src/lib/components/chat/MessageInput/VoiceModeSelector.svelte');
const exists = (path: string) => { try { readFileSync(path); return true; } catch { return false; } };
const load = async () => import(/* @vite-ignore */ modulePath);

describe('native voice output contract', () => {
	afterEach(async () => { if (exists(modulePath)) (await load()).voiceMode.set('text'); });
	it('defaults to silent text output without starting capture', async () => {
		expect(exists(modulePath), 'native shared mode store is missing').toBe(true);
		const { voiceMode, createVoicePlaybackGate } = await load();
		expect(get(voiceMode)).toBe('text');
		let cancellations = 0;
		const gate = createVoicePlaybackGate(() => cancellations++);
		gate.begin('text-answer', true);
		expect(gate.allows('text-answer')).toBe(false);
		expect(cancellations).toBe(0);
		gate.close();
	});
	it('invalidates pending audio synchronously on call → text without ending capture', async () => {
		const { voiceMode, createVoicePlaybackGate } = await load();
		voiceMode.set('call');
		const outputQueue = ['pending sentence'];
		let browserSpeaking = true;
		let serverPlaying = true;
		const capture = { active: true };
		const gate = createVoicePlaybackGate(() => {
			outputQueue.length = 0; browserSpeaking = false; serverPlaying = false;
		});
		gate.begin('answer-1', true);
		const pendingAudio = gate.checkpoint('answer-1');
		expect(pendingAudio()).toBe(true);
		voiceMode.set('text');
		expect(outputQueue).toEqual([]);
		expect(browserSpeaking || serverPlaying).toBe(false);
		expect(capture.active).toBe(true);
		expect(pendingAudio()).toBe(false);
		gate.close();
	});
	it('resuming call speaks only new responses, never an old or in-flight answer', async () => {
		const { voiceMode, createVoicePlaybackGate } = await load();
		voiceMode.set('call');
		const gate = createVoicePlaybackGate(() => {});
		gate.begin('old', true);
		const staleFetch = gate.checkpoint('old');
		voiceMode.set('text');
		gate.begin('text-turn', true);
		voiceMode.set('call');
		expect(gate.allows('old')).toBe(false);
		expect(gate.allows('text-turn')).toBe(false);
		expect(staleFetch()).toBe(false);
		gate.begin('future', true);
		expect(gate.allows('future')).toBe(true);
		expect(gate.allows('foreign')).toBe(false);
		gate.begin('outside-listening', false);
		expect(gate.allows('outside-listening')).toBe(false);
		gate.close();
	});
	it('cancels a pending native microphone permission request without reopening listening', async () => {
		const { createVoiceCaptureRequest } = await load();
		expect(typeof createVoiceCaptureRequest).toBe('function');
		let grant: (stream: any) => void;
		let stopped = false;
		let pending = false;
		const request = createVoiceCaptureRequest((value: boolean) => { pending = value; });
		const permission = request.start(() => new Promise((resolve) => { grant = resolve; }));
		expect(pending).toBe(true);
		expect(await request.start(() => { throw new Error('Duplicate permission request'); })).toBe(false);
		request.cancel();
		grant!({ getTracks: () => [{ stop: () => { stopped = true; } }] });
		expect(await permission).toBe(false);
		expect(stopped).toBe(true);
		expect(pending).toBe(false);
	});
	it('speaks replies with a voice for their language, not the default English voice', async () => {
		// Live defect: Samantha (en-US) given Chinese text with no lang ends in ~110 ms with no audio.
		const { chooseSpeechVoice } = await load();
		const english = { voiceURI: 'Samantha', lang: 'en-US' };
		const mainland = { voiceURI: 'Eddy', lang: 'zh-CN' };
		const taiwan = { voiceURI: 'Meijia', lang: 'zh-TW' };
		const japanese = { voiceURI: 'Kyoko', lang: 'ja-JP' };
		const voices = [english, mainland, taiwan, japanese];
		expect(chooseSpeechVoice(voices, 'Samantha', '哈喽哈喽，你好呀！today ok?')).toEqual({ voice: mainland, lang: 'zh-CN' });
		expect(chooseSpeechVoice(voices, undefined, '你好')).toEqual({ voice: mainland, lang: 'zh-CN' });
		expect(chooseSpeechVoice(voices, 'Meijia', '你好')).toEqual({ voice: taiwan, lang: 'zh-TW' });
		expect(chooseSpeechVoice(voices, 'Samantha', 'こんにちは、元気ですか')).toEqual({ voice: japanese, lang: 'ja-JP' });
		expect(chooseSpeechVoice(voices, 'Samantha', 'Hello there.')).toEqual({ voice: english });
		expect(chooseSpeechVoice(voices, undefined, 'Hello there.')).toEqual({});
		expect(chooseSpeechVoice([english], 'Samantha', '你好')).toEqual({ lang: 'zh-CN' });
		expect(chooseSpeechVoice([], undefined, '안녕하세요')).toEqual({ lang: 'ko-KR' });
	});
	it.each(['Chat.svelte', 'ChatControls.svelte', 'MessageInput.svelte', 'MessageInput/CallOverlay.svelte', 'MessageInput/CallPanel.svelte'])('compiles native integration %s', (file) => {
		const filename = resolve(source, 'src/lib/components/chat', file);
		expect(() => compile(readFileSync(filename, 'utf8'), { filename, generate: 'client' })).not.toThrow();
	});
	it('compiles the accessible two-option selector with native radios and 44px targets', async () => {
		expect(exists(componentPath), 'visible selector component is missing').toBe(true);
		const component = readFileSync(componentPath, 'utf8');
		const result = compile(component, { filename: componentPath, generate: 'server' });
		expect(result.warnings.filter((warning) => warning.code.startsWith('a11y'))).toEqual([]);
		expect(result.js.code).toContain('Phone call');
		expect(result.js.code).toContain('I speak → text');
		expect(component).toContain('type="radio"');
		expect(component).toContain('legend');
		expect(component).toContain('min-h-11');
		expect(component).toContain('flex-wrap');
		expect(component).not.toMatch(/getUserMedia|showCallOverlay\.set|onMount/);
	});
});
