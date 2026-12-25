import {
	type EditorTheme,
	KeybindingsManager,
	type TUI,
} from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { ModalEditor } from "./node_modules/pi-vim/index.ts";

const identity = (text: string) => text;

function createEditor(rows = 24, columns = 40) {
	const notifications: string[] = [];
	const tui = {
		terminal: { rows, columns },
		requestRender() {},
	} as unknown as TUI;
	const theme: EditorTheme = {
		borderColor: identity,
		selectList: {
			selectedPrefix: identity,
			selectedText: identity,
			description: identity,
			scrollInfo: identity,
			noMatch: identity,
		},
	};
	const editor = new ModalEditor(
		tui,
		theme,
		new KeybindingsManager({}) as unknown as ConstructorParameters<
			typeof ModalEditor
		>[2],
		{
			selectionColorizer: (text) => `<<${text}>>`,
		},
	);
	editor.setNotifyFn((message) => notifications.push(message));
	return { editor, notifications };
}

describe("pi-vim with installed Pi SDK", () => {
	it("moves across wrapped display lines with gj and gk after rendering", () => {
		const { editor, notifications } = createEditor();
		editor.setText("alpha beta gamma delta epsilon");
		editor.render(12);

		editor.handleInput("\x1b");
		editor.handleInput("0");
		const start = editor.getCursor();
		expect(start).toEqual({ line: 0, col: 0 });

		editor.handleInput("g");
		editor.handleInput("j");
		const afterDown = editor.getCursor();
		expect(afterDown.line).toBe(0);
		expect(afterDown.col).toBeGreaterThan(0);

		editor.handleInput("g");
		editor.handleInput("k");
		expect(editor.getCursor()).toEqual(start);
		expect(notifications).toEqual([]);
	});

	it("highlights Visual-mode selections after rendering", () => {
		const { editor, notifications } = createEditor();
		editor.preflightHost();
		editor.setText("abcdef");
		editor.render(20);

		editor.handleInput("\x1b");
		editor.handleInput("0");
		editor.handleInput("v");
		editor.handleInput("l");
		editor.handleInput("l");

		const rendered = editor.render(20);
		// Strip zero-width Pi fake-cursor APC markers so the assertion checks the
		// highlighted selection spans (`a`..`c`) and unhighlighted suffix (`def`).
		const stripped = (rendered[1] ?? "").replace(
			new RegExp("\\x1b_[\\s\\S]*?\\x07", "g"),
			"",
		);
		expect(stripped.trimEnd()).toBe("<<ab>><<c>>def");
		expect(notifications).toEqual([]);
	});

	it("excludes open autocomplete rows from Ctrl-F page size", async () => {
		const { editor, notifications } = createEditor(40, 40);
		editor.setAutocompleteProvider({
			triggerCharacters: ["/"],
			async getSuggestions() {
				return {
					prefix: "/",
					items: Array.from({ length: 10 }, (_, index) => ({
						value: `cmd${index}`,
						label: `cmd${index}`,
					})),
				};
			},
			applyCompletion(lines) {
				return { lines, cursorLine: 0, cursorCol: 0 };
			},
		});
		editor.setText("line0\nline1\nline2\nline3\nline4");
		editor.handleInput("\x1b");
		editor.handleInput("g");
		editor.handleInput("g");
		editor.handleInput("0");
		editor.handleInput("i");
		editor.handleInput("/");
		await vi.waitFor(() => {
			expect(editor.isShowingAutocomplete()).toBe(true);
		});

		editor.render(40);
		// Exit insert mode without triggering another render so Ctrl-F uses the
		// page height computed while autocomplete rows were rendered.
		editor.handleInput("\x1b");
		editor.handleInput("\x06");

		// Five text rows give page=5 (Ctrl-F moves 3 rows); counting the 10
		// completion rows would clamp page=12 and jump to line 4.
		expect(editor.getCursor().line).toBe(3);
		expect(notifications).toEqual([]);
	});
});
