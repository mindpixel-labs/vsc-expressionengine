import * as assert from 'assert';

// You can import and use all API from the 'vscode' module
// as well as import your extension to test it
import * as vscode from 'vscode';
import EEFormatterService from '../../services/EEFormatterService';

suite('Extension Test Suite', () => {
	vscode.window.showInformationMessage('Start all tests.');

	test('Sample test', () => {
		assert.strictEqual(-1, [1, 2, 3].indexOf(5));
		assert.strictEqual(-1, [1, 2, 3].indexOf(0));
	});
});

suite('EE Formatter', () => {
	test('Formatter expands EE tags but preserves surrounding content exactly', async () => {
		const formatter = new EEFormatterService();
		const content = `{layout="layouts/_base"}
{if segment_2}
\t{redirect="404"}
{/if}

{exp:speedy:fragment key="home/item" ttl="0"}
    <main class="main">
\t\t<section class="section">
            <ul class="services">
\t\t\t\t<li class="service"><p>One</p></li>
                <li class="service"><p>Two</p></li>
\t\t\t<li class="service"><p>Three</p></li>
            </ul>
        </section>
    </main>
{/exp:speedy:fragment}`;

		const doc = await vscode.workspace.openTextDocument({
			content,
			language: 'html'
		});

		const edits = await formatter.provideDocumentFormattingEdits(
			doc,
			{ tabSize: 4, insertSpaces: true },
			{ isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => {} }) }
		);

		assert.ok(edits && edits.length > 0, 'Formatter should produce edits');

		const edit = edits![0];
		const result = edit.newText;

		// EE tags expanded - attributes on separate lines
		assert.ok(
			result.includes('{exp:speedy:fragment') && result.includes('key="home/item"') && result.includes('ttl="0"'),
			'exp:speedy:fragment should have attributes wrapped'
		);

		// HTML preserved exactly (including mixed tabs/spaces)
		assert.ok(result.includes('\t\t<section'), 'HTML tabs preserved');
		assert.ok(result.includes('<li class="service"><p>One</p></li>'), 'HTML content preserved');
	});

	test('Formatter preserves HTML exactly - only EE tags are expanded', async () => {
		const formatter = new EEFormatterService();
		const content = `{exp:speedy:fragment key="home/item" ttl="0"}
    <div class="intro">
		<div id="typed-strings">
			<p>Build Websites</p>
		</div><!-- /#typed-strings -->

		<h1 class="homepage">We <span class="js-typed"></span></h1>
	</div><!-- /.intro -->
{/exp:speedy:fragment}`;

		const doc = await vscode.workspace.openTextDocument({
			content,
			language: 'html'
		});

		const edits = await formatter.provideDocumentFormattingEdits(
			doc,
			{ tabSize: 4, insertSpaces: true },
			{ isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => {} }) }
		);

		assert.ok(edits && edits.length > 0, 'Formatter should produce edits');
		const result = edits![0].newText;

		// exp:speedy:fragment expanded
		assert.ok(result.includes('{exp:speedy:fragment') && result.includes('key="home/item"'), 'EE tag expanded');

		// HTML structure preserved exactly (tabs, spaces, hierarchy)
		assert.ok(result.includes('		<div id="typed-strings">'), 'HTML indent preserved');
		assert.ok(result.includes('	</div><!-- /.intro -->'), 'HTML closing preserved');
	});

	test('Formatter does not change content with only if/layout tags', async () => {
		const formatter = new EEFormatterService();
		const content = `<li>
    <a href="{page_url}">
        {if page_alt_title}
            {page_alt_title}
        {if:else}
            {title}
        {/if}
    </a>
</li>`;

		const doc = await vscode.workspace.openTextDocument({
			content,
			language: 'html'
		});

		const edits = await formatter.provideDocumentFormattingEdits(
			doc,
			{ tabSize: 4, insertSpaces: true },
			{ isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => {} }) }
		);

		// if/layout tags are not expanded - no edits
		assert.strictEqual(edits?.length ?? 0, 0, 'Content with only if/layout tags should produce no edits');
	});

	test('Formatter expands exp: tags with multiple attributes', async () => {
		const formatter = new EEFormatterService();
		const content = `{exp:jcogs_img:pair src="x" save_type='webp'}
                    <img src="{made}" alt="Test" />
                {/exp:jcogs_img:pair}`;

		const doc = await vscode.workspace.openTextDocument({
			content,
			language: 'html'
		});

		const edits = await formatter.provideDocumentFormattingEdits(
			doc,
			{ tabSize: 4, insertSpaces: true },
			{ isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => {} }) }
		);

		assert.ok(edits && edits.length > 0, 'Formatter should produce edits');
		const result = edits![0].newText;

		// exp:jcogs_img:pair expanded
		assert.ok(result.includes('{exp:jcogs_img:pair'), 'EE tag present');
		assert.ok(result.includes('src="x"') && result.includes("save_type='webp'"), 'Attributes on separate lines');
		// HTML preserved
		assert.ok(result.includes('<img src="{made}" alt="Test" />'), 'HTML unchanged');
	});

	test('Formatter is idempotent - formatting twice yields same result', async () => {
		const formatter = new EEFormatterService();
		const content = `{layout="layouts/_base"}
{if segment_2}
\t{redirect="404"}
{/if}

{exp:speedy:fragment key="home/item" ttl="0"}
    <main class="main">
        <section class="section">
            <ul>
                <li>One</li>
                <li>Two</li>
            </ul>
        </section>
    </main>
{/exp:speedy:fragment}`;

		const doc = await vscode.workspace.openTextDocument({
			content,
			language: 'html'
		});

		const edits1 = await formatter.provideDocumentFormattingEdits(
			doc,
			{ tabSize: 4, insertSpaces: true },
			{ isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => {} }) }
		);

		assert.ok(edits1 && edits1.length > 0, 'First format should produce edits');
		const formatted = edits1![0].newText;

		const doc2 = await vscode.workspace.openTextDocument({
			content: formatted,
			language: 'html'
		});

		const edits2 = await formatter.provideDocumentFormattingEdits(
			doc2,
			{ tabSize: 4, insertSpaces: true },
			{ isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => {} }) }
		);

		// Second format should produce no edits (already correctly formatted)
		assert.strictEqual(edits2?.length ?? 0, 0, 'Formatting already-formatted content should return no edits');
	});
});
