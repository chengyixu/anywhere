import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const source = process.env.OPENWEBUI_SOURCE!;
const dependency = (name: string) => import(/* @vite-ignore */ resolve(source, 'node_modules', name, 'dist/index.js'));

const enterLineText = () => {
	const component = readFileSync(resolve(source, 'src/lib/components/common/RichTextInput.svelte'), 'utf8');
	const branch = component.slice(component.indexOf("if (event.key === 'Enter') {"));
	const start = branch.indexOf('const { $from } = state.selection;');
	const end = branch.indexOf(';', branch.indexOf('const lineText =')) + 1;
	expect(start, 'Enter handler line lookup is missing').toBeGreaterThan(-1);
	return new Function('state', `${branch.slice(start, end)}\nreturn lineText;`) as (state: unknown) => string;
};

describe('composer Enter handler', () => {
	it('reads the current line when the selection spans the whole document', async () => {
		const { EditorState, AllSelection, TextSelection } = await dependency('prosemirror-state');
		const { schema } = await dependency('prosemirror-schema-basic');
		const doc = schema.node('doc', null, [
			schema.node('paragraph', null, [schema.text('```js')]),
			schema.node('paragraph', null, [schema.text('world')])
		]);
		const lineText = enterLineText();
		const everything = EditorState.create({ doc, selection: new AllSelection(doc) });
		expect(() => lineText(everything)).not.toThrow();
		expect(lineText(everything)).toBe('```js\nworld');
		const caret = EditorState.create({ doc, selection: TextSelection.create(doc, 3) });
		expect(lineText(caret)).toBe('```js');
	});
});
