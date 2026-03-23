import * as vscode from 'vscode';

/**
 * Interface for EE tag match results
 */
interface EETagMatch {
    fullMatch: string;
    content: string;
    isClosing: boolean;
    isPair: boolean;
    lineSpan: number;
    startPos: number;
    endPos: number;
}

/**
 * Interface for closing tag information
 */
interface ClosingTagInfo {
    lineIndex: number;
    startPos: number;
    endPos: number;
    content: string;
}

/**
 * Interface for formatting result
 */
interface FormatResult {
    formattedLines: string[];
    skipLines: number;
}

/**
 * ExpressionEngine Code Formatter Service
 *
 * Provides formatting capabilities for ExpressionEngine tags within HTML documents.
 * Handles attribute wrapping, indentation, and nested tag structures.
 *
 * Key Features:
 * - Brace counting algorithm for accurate EE tag detection
 * - Assignment state tracking for proper attribute parsing
 * - HTML structure parsing for correct indentation
 * - Context-aware indentation calculation
 * - Support for nested EE tags and complex HTML structures
 */
export default class EEFormatterService implements vscode.DocumentFormattingEditProvider {

    /**
     * Provides document formatting edits for ExpressionEngine tags
     *
     * Uses a full-document indentation pass for consistent structure-based formatting,
     * then applies EE tag attribute wrapping where appropriate.
     *
     * @param document - The document to format
     * @param options - VS Code formatting options (indentation, etc.)
     * @param token - Cancellation token for long-running operations
     * @returns Promise resolving to array of text edits, or undefined if no changes needed
     */
    public provideDocumentFormattingEdits(
        document: vscode.TextDocument,
        options: vscode.FormattingOptions,
        token: vscode.CancellationToken
    ): vscode.ProviderResult<vscode.TextEdit[]> {

        const text = document.getText();
        const lines = text.split('\n');

        // Get EE formatting configuration
        const config = vscode.workspace.getConfiguration('ee.format');
        const wrapAttributes = config.get<string>('wrapAttributes', 'auto');

        // Use indentation from editor (Tab Size, Insert Spaces) or ee.format override
        const insertSpaces = config.has('insertSpaces') ? config.get<boolean>('insertSpaces')! : options.insertSpaces;
        const tabSize = config.has('tabSize') ? config.get<number>('tabSize')! : options.tabSize;
        const indentChar = insertSpaces ? ' '.repeat(tabSize) : '\t';

        // EE tag expansion only - preserve all surrounding content (HTML, whitespace) exactly
        const outputLines = this.expandEETags(lines, indentChar, tabSize, wrapAttributes, insertSpaces, token);

        const formattedText = outputLines.join('\n') + (text.endsWith('\n') ? '\n' : '');
        if (formattedText === text) {
            return [];
        }

        return [
            vscode.TextEdit.replace(
                new vscode.Range(0, 0, document.lineCount, 0),
                formattedText
            )
        ];
    }

    /**
     * Phase 1: Apply indentation only - no EE tag expansion.
     * Each line gets its structural indent from the map.
     */
    private applyIndentationOnly(
        lines: string[],
        indentMap: Map<number, number>,
        indentChar: string,
        tabSize: number,
        token: vscode.CancellationToken
    ): string[] {
        const output: string[] = [];
        let inEEComment = false;

        for (let i = 0; i < lines.length; i++) {
            if (token.isCancellationRequested) { return []; }

            const line = lines[i];
            const indentLevel = this.getIndentLevelForLine(indentMap, lines, i);
            const indent = indentChar.repeat(indentLevel);
            const trimmed = line.trim();

            if (trimmed.startsWith('{!--')) {
                inEEComment = !trimmed.includes('--}');
                output.push(trimmed ? indent + trimmed : '');
                continue;
            }
            if (inEEComment) {
                inEEComment = !trimmed.includes('--}');
                output.push(trimmed ? indent + trimmed : '');
                continue;
            }

            output.push(trimmed ? indent + this.normalizeLineWhitespace(trimmed, indentChar !== '\t', tabSize) : '');
        }
        return output;
    }

    /**
     * Phase 2: Expand EE tags in already-indented lines.
     * Only changes EE tag formatting; preserves indentation structure.
     */
    private expandEETags(
        lines: string[],
        indentChar: string,
        tabSize: number,
        wrapAttributes: string,
        insertSpaces: boolean,
        token: vscode.CancellationToken
    ): string[] {
        const output: string[] = [];
        let i = 0;
        let inEEComment = false;

        while (i < lines.length) {
            if (token.isCancellationRequested) { return []; }

            const line = lines[i];
            const trimmed = line.trim();

            if (trimmed.startsWith('{!--')) {
                inEEComment = !trimmed.includes('--}');
                output.push(line);
                i++;
                continue;
            }
            if (inEEComment) {
                inEEComment = !trimmed.includes('--}');
                output.push(line);
                i++;
                continue;
            }

            const eeTagMatch = this.findEETag(line, 0);
            const inCommentOrPHP = eeTagMatch && (
                this.isInsideCommentAtPosition(line, eeTagMatch.startPos, false, false) ||
                this.isInsidePHPAtPosition(line, eeTagMatch.startPos, false)
            );

            if (eeTagMatch && !inCommentOrPHP) {
                const { tagName } = this.parseEETagAttributes(eeTagMatch.content);
                const closingTagInfo = this.findClosingTag(tagName, lines, i, eeTagMatch.endPos);

                if (closingTagInfo && closingTagInfo.lineIndex > i) {
                    const blockLines = this.formatEETagBlockExpansionOnly(
                        lines, i, closingTagInfo,
                        indentChar, tabSize, wrapAttributes, insertSpaces
                    );
                    output.push(...blockLines);
                    i = closingTagInfo.lineIndex + 1;
                    continue;
                }
            }

            const expanded = this.processSingleLineExpansionOnly(
                line, indentChar, tabSize, wrapAttributes, insertSpaces
            );
            output.push(expanded);
            i++;
        }
        return output;
    }

    /**
     * Expand EE tag block only - lines are already indented; preserve their indent, optionally expand the opening tag
     */
    private formatEETagBlockExpansionOnly(
        lines: string[],
        startLineIndex: number,
        closingTagInfo: ClosingTagInfo,
        indentChar: string,
        tabSize: number,
        wrapAttributes: string,
        insertSpaces: boolean
    ): string[] {
        const output: string[] = [];
        const line = lines[startLineIndex];
        const eeTagMatch = this.findEETag(line, 0)!;
        const beforeTag = line.substring(0, eeTagMatch.startPos);
        const afterTag = (startLineIndex === closingTagInfo.lineIndex)
            ? line.substring(eeTagMatch.endPos, closingTagInfo.startPos)
            : line.substring(eeTagMatch.endPos);

        const indent = line.match(/^\s*/)![0];
        const { tagName, attributes } = this.parseEETagAttributes(eeTagMatch.content);
        const shouldExpand = this.shouldExpandEETag(tagName, attributes, wrapAttributes, beforeTag);

        // Use same indent style as the line (tabs vs spaces) for new attribute lines
        const attrIncrement = indent.includes('\t') ? '\t' : indentChar;

        if (shouldExpand) {
            output.push(`${indent}{${tagName}`);
            for (const attr of attributes) {
                output.push(`${indent}${attrIncrement}${attr}`);
            }
            output.push(`${indent}}${afterTag.trimStart()}`);
        } else {
            output.push(line);
        }

        let contentLineIndex = startLineIndex + 1;
        let contentInEEComment = false;
        while (contentLineIndex < closingTagInfo.lineIndex) {
            const contentLine = lines[contentLineIndex];
            const trimmedContent = contentLine.trim();

            if (trimmedContent.startsWith('{!--')) {
                contentInEEComment = !trimmedContent.includes('--}');
                output.push(contentLine);
                contentLineIndex++;
                continue;
            }
            if (contentInEEComment) {
                contentInEEComment = !trimmedContent.includes('--}');
                output.push(contentLine);
                contentLineIndex++;
                continue;
            }

            const nestedEETag = this.findEETag(contentLine, 0);
            const nestedInComment = nestedEETag && (
                this.isInsideCommentAtPosition(contentLine, nestedEETag.startPos, false, false) ||
                this.isInsidePHPAtPosition(contentLine, nestedEETag.startPos, false)
            );

            if (nestedEETag && !nestedInComment) {
                const { tagName: nestedTagName } = this.parseEETagAttributes(nestedEETag.content);
                const nestedClosing = this.findClosingTag(nestedTagName, lines, contentLineIndex, nestedEETag.endPos);

                if (nestedClosing && nestedClosing.lineIndex > contentLineIndex) {
                    const nestedBlock = this.formatEETagBlockExpansionOnly(
                        lines, contentLineIndex, nestedClosing,
                        indentChar, tabSize, wrapAttributes, insertSpaces
                    );
                    output.push(...nestedBlock);
                    contentLineIndex = nestedClosing.lineIndex + 1;
                    continue;
                }
            }

            const processed = this.processSingleLineExpansionOnly(
                contentLine, indentChar, tabSize, wrapAttributes, insertSpaces
            );
            output.push(processed);
            contentLineIndex++;
        }

        const closingLine = lines[closingTagInfo.lineIndex];
        output.push(closingLine);
        return output;
    }

    /**
     * Expand EE tag on single line only - preserve existing indent
     */
    private processSingleLineExpansionOnly(
        line: string,
        indentChar: string,
        tabSize: number,
        wrapAttributes: string,
        insertSpaces: boolean
    ): string {
        const trimmed = line.trim();
        if (!trimmed) { return ''; }

        const eeTagMatch = this.findEETag(line, 0);
        if (!eeTagMatch) {
            return line;
        }

        const beforeTag = line.substring(0, eeTagMatch.startPos).trim();
        const afterTag = line.substring(eeTagMatch.endPos).trim();
        if (beforeTag.endsWith('="') || beforeTag.endsWith("='") || beforeTag.includes('>') ||
            (beforeTag.includes('<') && !beforeTag.includes('>'))) {
            return line;
        }

        const { tagName, attributes } = this.parseEETagAttributes(eeTagMatch.content);
        const shouldExpand = this.shouldExpandEETag(tagName, attributes, wrapAttributes, beforeTag);

        if (shouldExpand && attributes.length > 0) {
            const indent = line.match(/^\s*/)![0];
            const attrIncrement = indent.includes('\t') ? '\t' : indentChar;
            const outLines: string[] = [`${indent}{${tagName}`];
            for (const attr of attributes) {
                outLines.push(`${indent}${attrIncrement}${attr}`);
            }
            outLines.push(`${indent}}${afterTag ? ' ' + afterTag : ''}`);
            return outLines.join('\n');
        }
        return line;
    }

    /**
     * Convert leading whitespace to indent level (0, 1, 2, ...).
     * Both tabs and spaces are normalized to "level" for comparison.
     */
    private getIndentLevelFromWhitespace(whitespace: string, indentChar: string, tabSize: number): number {
        if (!whitespace) { return 0; }
        const tabs = (whitespace.match(/\t/g) || []).length;
        const spaces = whitespace.replace(/\t/g, '').length;
        return tabs + Math.floor(spaces / tabSize);
    }

    /**
     * Get indent level for a line from the map, or infer from context for empty/skipped lines
     */
    private getIndentLevelForLine(indentMap: Map<number, number>, lines: string[], lineIndex: number): number {
        if (indentMap.has(lineIndex)) {
            return indentMap.get(lineIndex)!;
        }
        // Empty or unprocessed lines: use previous non-empty level, or 0
        for (let i = lineIndex - 1; i >= 0; i--) {
            if (indentMap.has(i)) {
                return indentMap.get(i)!;
            }
        }
        return 0;
    }

    /**
     * Check if line is only a comment or PHP (no structural content)
     */
    private isCommentOrPHPOnlyLine(line: string): boolean {
        const t = line.trim();
        return t.startsWith('<!--') || t.startsWith('{!--') || t.startsWith('<?');
    }

    /**
     * Build full-document indent map. Every line gets a structural indent level based on
     * HTML tags and EE blocks. Ensures consistent indentation across the entire document.
     */
    private buildFullDocumentIndentMap(
        lines: string[],
        indentChar: string,
        tabSize: number
    ): Map<number, number> {
        return this.parseHTMLStructure(lines, 0, lines.length);
    }

    /**
     * Format an entire EE paired tag block (opening + content + closing) using the indent map.
     */
    private formatEETagBlock(
        lines: string[],
        startLineIndex: number,
        closingTagInfo: ClosingTagInfo,
        indentMap: Map<number, number>,
        indentChar: string,
        tabSize: number,
        wrapAttributes: string
    ): string[] {
        const output: string[] = [];
        const line = lines[startLineIndex];
        const eeTagMatch = this.findEETag(line, 0)!;
        const beforeTag = line.substring(0, eeTagMatch.startPos);
        const afterTag = (startLineIndex === closingTagInfo.lineIndex)
            ? line.substring(eeTagMatch.endPos, closingTagInfo.startPos)
            : line.substring(eeTagMatch.endPos);

        const indentLevel = this.getIndentLevelForLine(indentMap, lines, startLineIndex);
        const openingIndent = indentChar.repeat(indentLevel);

        const { tagName, attributes } = this.parseEETagAttributes(eeTagMatch.content);
        const shouldExpand = this.shouldExpandEETag(tagName, attributes, wrapAttributes, beforeTag);

        if (shouldExpand) {
            output.push(`${openingIndent}{${tagName}`);
            for (const attr of attributes) {
                output.push(`${openingIndent}${indentChar}${attr}`);
            }
            output.push(`${openingIndent}}${afterTag}`);
        } else {
            output.push(`${openingIndent}${line.trim()}`);
        }

        // Content lines (between opening and closing)
        let contentLineIndex = startLineIndex + 1;
        let inEEComment = false;
        while (contentLineIndex < closingTagInfo.lineIndex) {
            const contentLine = lines[contentLineIndex];
            const contentIndentLevel = this.getIndentLevelForLine(indentMap, lines, contentLineIndex);
            const contentIndent = indentChar.repeat(contentIndentLevel);
            const trimmedContent = contentLine.trim();

            if (trimmedContent.startsWith('{!--')) {
                inEEComment = !trimmedContent.includes('--}');
                output.push(trimmedContent ? contentIndent + trimmedContent : '');
                contentLineIndex++;
                continue;
            }
            if (inEEComment) {
                inEEComment = !trimmedContent.includes('--}');
                output.push(trimmedContent ? contentIndent + trimmedContent : '');
                contentLineIndex++;
                continue;
            }

            if (trimmedContent.startsWith('<!--') || trimmedContent.startsWith('<?')) {
                output.push(trimmedContent ? contentIndent + trimmedContent : '');
                contentLineIndex++;
                continue;
            }

            const nestedEETag = this.findEETag(contentLine, 0);
            const inComment = nestedEETag && (
                this.isInsideCommentAtPosition(contentLine, nestedEETag.startPos, false, false) ||
                this.isInsidePHPAtPosition(contentLine, nestedEETag.startPos, false)
            );

            if (nestedEETag && !inComment) {
                const { tagName: nestedTagName } = this.parseEETagAttributes(nestedEETag.content);
                const nestedClosing = this.findClosingTag(nestedTagName, lines, contentLineIndex, nestedEETag.endPos);

                if (nestedClosing && nestedClosing.lineIndex > contentLineIndex) {
                    const nestedBlock = this.formatEETagBlock(
                        lines, contentLineIndex, nestedClosing,
                        indentMap, indentChar, tabSize, wrapAttributes
                    );
                    output.push(...nestedBlock);
                    contentLineIndex = nestedClosing.lineIndex + 1;
                    continue;
                }
            }

            const processed = this.processSingleLine(
                contentLine, contentIndent, indentChar, tabSize,
                wrapAttributes, indentChar !== '\t'
            );
            output.push(processed);
            contentLineIndex++;
        }

        // Closing tag
        const closingIndentLevel = this.getIndentLevelForLine(indentMap, lines, closingTagInfo.lineIndex);
        const closingIndent = indentChar.repeat(closingIndentLevel);
        const closingLine = lines[closingTagInfo.lineIndex];
        const closingAfterTag = closingLine.substring(closingTagInfo.endPos);
        output.push(`${closingIndent}{${closingTagInfo.content}}${closingAfterTag}`);

        return output;
    }

    /**
     * Process a single line: apply indent and optionally expand an EE tag.
     */
    private processSingleLine(
        line: string,
        indent: string,
        indentChar: string,
        tabSize: number,
        wrapAttributes: string,
        insertSpaces: boolean
    ): string {
        const trimmed = line.trim();
        if (!trimmed) {return '';}

        const eeTagMatch = this.findEETag(line, 0);
        if (!eeTagMatch) {
            return indent + this.normalizeLineWhitespace(trimmed, insertSpaces, tabSize);
        }

        const beforeTag = line.substring(0, eeTagMatch.startPos).trim();
        const afterTag = line.substring(eeTagMatch.endPos).trim();

        if (beforeTag.endsWith('="') || beforeTag.endsWith("='") || beforeTag.includes('>') ||
            (beforeTag.includes('<') && !beforeTag.includes('>'))) {
            return indent + this.normalizeLineWhitespace(trimmed, insertSpaces, tabSize);
        }

        const { tagName, attributes } = this.parseEETagAttributes(eeTagMatch.content);
        const shouldExpand = this.shouldExpandEETag(tagName, attributes, wrapAttributes, beforeTag);

        if (shouldExpand && attributes.length > 0) {
            const outLines: string[] = [];
            outLines.push(`${indent}{${tagName}`);
            for (const attr of attributes) {
                outLines.push(`${indent}${indentChar}${attr}`);
            }
            outLines.push(`${indent}}${afterTag ? ' ' + afterTag : ''}`);
            return outLines.join('\n');
        }

        return indent + this.normalizeLineWhitespace(trimmed, insertSpaces, tabSize);
    }

    /**
     * Normalize line content (convert tabs to spaces when using spaces)
     */
    private normalizeLineWhitespace(line: string, insertSpaces: boolean, tabSize: number): string {
        if (!insertSpaces) {return line;}
        return line.replace(/\t/g, ' '.repeat(tabSize));
    }

    /**
     * Determine if an EE tag should have its attributes expanded onto separate lines.
     * Always wraps attributes for eligible tags when attributes exist.
     */
    private shouldExpandEETag(
        tagName: string,
        attributes: string[],
        wrapAttributes: string,
        beforeTag: string
    ): boolean {
        if (wrapAttributes === 'preserve') {return false;}
        if (attributes.length === 0) {return false;}

        const isIfTag = tagName === 'if' || tagName.startsWith('if:');
        const isLayoutTag = tagName.startsWith('layout');
        if (isIfTag || isLayoutTag) {return false;}

        const isExpTag = tagName.startsWith('exp:');

        if (isExpTag) {
            if (wrapAttributes === 'force') {return true;}
            if (wrapAttributes === 'auto') {return true;} // always wrap exp: tags with attributes
            return attributes.length > 1;
        }

        return (
            wrapAttributes === 'force' ||
            (wrapAttributes === 'force-expand-multiline' && attributes.length > 1) ||
            (wrapAttributes === 'auto' && attributes.length > 1)
        );
    }

    /**
     * Finds ExpressionEngine tags in a line using brace counting.
     * Ignores EE comments ({!-- ... --}).
     *
     * @param line - The line to search for EE tags
     * @param afterPos - Only consider tags starting at or after this position
     * @returns EETagMatch object if found, null otherwise
     */
    private findEETag(line: string, afterPos = 0): EETagMatch | null {
        // Handle nested braces in EE tags
        let braceCount = 0;
        let start = -1;
        let end = -1;

        for (let i = afterPos; i < line.length; i++) {
            if (line[i] === '{') {
                if (start === -1) {
                    start = i;
                }
                braceCount++;
            } else if (line[i] === '}') {
                braceCount--;
                if (braceCount === 0 && start !== -1) {
                    end = i;
                    break;
                }
            }
        }

        if (start !== -1 && end !== -1) {
            const fullMatch = line.substring(start, end + 1);
            const content = line.substring(start + 1, end);

            // Skip EE comments ({!-- ... --})
            if (content.startsWith('!--')) {
                return this.findEETag(line, end + 1);
            }

            // Check if it's a tag that can have attributes (exp: tags, pagination_links, etc.)
            const hasColon = content.includes(':');
            const hasAttributes = content.includes(' ') && content.includes('=');
            if ((hasColon || hasAttributes) && !content.startsWith('/')) {
                return {
                    fullMatch,
                    content,
                    isClosing: false,
                    isPair: true,
                    lineSpan: 1,
                    startPos: start,
                    endPos: end + 1
                };
            }
        }

        return null;
    }

    /**
     * Convert leading whitespace to the user's preferred indent (spaces or tabs).
     */
    private normalizeIndent(whitespace: string, indentChar: string, tabSize: number): string {
        let level = 0;
        let i = 0;
        while (i < whitespace.length) {
            if (whitespace[i] === '\t') {
                level++;
                i++;
            } else if (whitespace[i] === ' ') {
                let spaces = 0;
                while (i < whitespace.length && whitespace[i] === ' ') {
                    spaces++;
                    i++;
                }
                level += Math.max(1, Math.ceil(spaces / tabSize));
            } else {
                break;
            }
        }
        return indentChar.repeat(level);
    }

    /**
     * Formats an ExpressionEngine tag based on its type and attributes
     *
     * @param eeTagMatch - The matched EE tag information
     * @param lines - All document lines for context
     * @param currentLineIndex - Current line being processed
     * @param indentChar - Character(s) used for indentation
     * @param tabSize - Spaces per indent level (for normalizing)
     * @param wrapAttributes - Configuration for attribute wrapping
     * @returns FormatResult with formatted lines and skip count
     */
    private formatEETag(
        tagMatch: EETagMatch,
        lines: string[],
        startLineIndex: number,
        indentChar: string,
        tabSize: number,
        wrapAttributes: string
    ): { formattedLines: string[]; skipLines: number } {

        const line = lines[startLineIndex];
        const beforeTag = line.substring(0, tagMatch.startPos);
        const normalizedBeforeTag = this.normalizeIndent(beforeTag, indentChar, tabSize);
        const afterTag = line.substring(tagMatch.endPos);

        // Never wrap attributes for tags inside HTML attribute values - it would break the HTML
        if (beforeTag.endsWith('="') || beforeTag.endsWith("='")) {
            return { formattedLines: [line], skipLines: 0 };
        }

        // Never wrap attributes for tags inline within HTML content (e.g. <p>&copy; {current_time format="%Y"}</p>)
        if (beforeTag.includes('>')) {
            return { formattedLines: [line], skipLines: 0 };
        }

        // Never wrap attributes for tags inside HTML opening tags (e.g. <div class="x" {exp:tag ...} >)
        if (beforeTag.includes('<') && !beforeTag.includes('>')) {
            return { formattedLines: [line], skipLines: 0 };
        }

        // Calculate proper indentation from surrounding context (normalized to user settings)
        const contextIndent = this.calculateContextIndentation(lines, startLineIndex, indentChar, tabSize);

        // Extract attributes from the tag content
        const tagContent = tagMatch.content;
        const { tagName, attributes } = this.parseEETagAttributes(tagContent);

        if (wrapAttributes === 'preserve') {
            // Don't format if preserve is set
            return { formattedLines: [line], skipLines: 0 };
        }

        // For exp: tags, always format if they have attributes
        // For if/layout tags, never format (keep as single line - often used inline)
        // For other tags, use the wrap attributes setting
        const isExpTag = tagName.startsWith('exp:');
        const isIfTag = tagName === 'if' || tagName.startsWith('if:');
        // layout="path" parses as tagName "layout=\"path\"", so use startsWith
        const isLayoutTag = tagName.startsWith('layout');
        const shouldWrap = (isIfTag || isLayoutTag) ?
            false : // Never format if/layout tags
            (isExpTag ?
                (attributes.length > 0) : // Always format exp tags with attributes
                (attributes.length > 0 && (
                    wrapAttributes === 'force' ||
                    (wrapAttributes === 'force-expand-multiline' && attributes.length > 1) ||
                    (wrapAttributes === 'auto' && attributes.length > 1)
                )));

        if (!shouldWrap || attributes.length === 0) {
            return { formattedLines: [line], skipLines: 0 };
        }

        // Check if this is a paired tag that spans multiple lines
        const closingTagInfo = this.findClosingTag(tagName, lines, startLineIndex, tagMatch.endPos);

        if (closingTagInfo) {
            // When opening and closing are on the same line, afterTag must exclude the closing tag
            // to avoid duplicating it in the output
            const effectiveAfterTag = (startLineIndex === closingTagInfo.lineIndex)
                ? line.substring(tagMatch.endPos, closingTagInfo.startPos)
                : afterTag;

            // Format paired tag with content indentation
            const formattedLines = this.formatPairedEETag(
                lines,
                startLineIndex,
                closingTagInfo,
                indentChar,
                tabSize,
                tagName,
                attributes,
                normalizedBeforeTag,
                effectiveAfterTag,
                wrapAttributes
            );

            // Skip the lines that were processed
            return { formattedLines, skipLines: closingTagInfo.lineIndex - startLineIndex };
        } else {
            // Format single-line tag
            const formattedLines = this.formatSingleLineEETag(
                tagName,
                attributes,
                normalizedBeforeTag,
                afterTag,
                indentChar
            );
            return { formattedLines, skipLines: 0 };
        }
    }

    /**
     * Format a single-line EE tag
     */
    private formatSingleLineEETag(
        tagName: string,
        attributes: string[],
        beforeTag: string,
        afterTag: string,
        indentChar: string
    ): string[] {
        const formattedLines: string[] = [];

        // Opening tag with tag name
        formattedLines.push(`${beforeTag}{${tagName}`);

        // Attributes on separate lines
        for (const attribute of attributes) {
            formattedLines.push(`${beforeTag}${indentChar}${attribute}`);
        }

        // Closing brace
        formattedLines.push(`${beforeTag}}${afterTag}`);

        return formattedLines;
    }

    /**
     * Format a paired EE tag with content indentation
     */
    private formatPairedEETag(
        lines: string[],
        startLineIndex: number,
        closingTagInfo: ClosingTagInfo,
        indentChar: string,
        tabSize: number,
        tagName: string,
        attributes: string[],
        openingIndent: string,
        afterTag: string,
        wrapAttributes: string
    ): string[] {
        const formattedLines: string[] = [];

        // Opening tag with tag name (openingIndent already normalized)
        formattedLines.push(`${openingIndent}{${tagName}`);

        // Attributes on separate lines
        for (const attribute of attributes) {
            formattedLines.push(`${openingIndent}${indentChar}${attribute}`);
        }

        // Closing brace of opening tag
        formattedLines.push(`${openingIndent}}${afterTag}`);

        // Add content between tags, preserving relative indentation structure
        const contentLines = [];
        const contentStart = startLineIndex + 1;
        const contentEnd = closingTagInfo.lineIndex;
        const isAlreadyFormatted = this.isAlreadyFormattedContent(lines, contentStart, contentEnd);

        if (isAlreadyFormatted) {
            // Preserve structure but normalize indentation to user settings
            for (let i = contentStart; i < contentEnd; i++) {
                const contentLine = lines[i];
                if (contentLine.trim()) {
                    const leading = contentLine.substring(0, contentLine.length - contentLine.trimStart().length);
                    const normalized = this.normalizeIndent(leading, indentChar, tabSize);
                    contentLines.push(`${normalized}${contentLine.trim()}`);
                } else {
                    contentLines.push(contentLine);
                }
            }
        } else {
            const htmlStructure = this.parseHTMLStructure(lines, contentStart, contentEnd);
            for (let i = contentStart; i < contentEnd; i++) {
                const contentLine = lines[i];
                if (contentLine.trim()) {
                    const trimmedContent = contentLine.trim();
                    const indentLevel = htmlStructure.get(i) || 0;

                    const baseIndent = openingIndent + indentChar;
                    const finalIndent = baseIndent + indentChar.repeat(indentLevel);

                    contentLines.push(`${finalIndent}${trimmedContent}`);
                } else {
                    contentLines.push(contentLine);
                }
            }
        }

        // Process any nested EE tags in the content (skip when already formatted)
        const processedContentLines = isAlreadyFormatted
            ? contentLines
            : this.processNestedEETags(contentLines, indentChar, tabSize, wrapAttributes);
        formattedLines.push(...processedContentLines);

        // Add closing tag with proper indentation
        const closingLine = lines[closingTagInfo.lineIndex];
        const closingAfterTag = closingLine.substring(closingTagInfo.endPos);
        formattedLines.push(`${openingIndent}{${closingTagInfo.content}}${closingAfterTag}`);

        return formattedLines;
    }

    /**
     * Find the closing tag for a paired EE tag.
     * Uses depth counting to correctly match nested tags of the same type.
     * Searches from the current line (including same-line closing tags).
     *
     * @param openingTagEndPos - When the opening tag is on startLineIndex, search only after this position
     */
    private findClosingTag(
        tagName: string,
        lines: string[],
        startLineIndex: number,
        openingTagEndPos?: number
    ): ClosingTagInfo | null {
        const escapedTagName = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const openingRegex = new RegExp(`\\{${escapedTagName}(?:\\s|\\})`);
        const closingRegex = new RegExp(`\\{\\s*/${escapedTagName}\\s*\\}`);

        let depth = 1;

        for (let i = startLineIndex; i < lines.length; i++) {
            const line = lines[i];
            const searchStart = (i === startLineIndex && openingTagEndPos !== undefined)
                ? openingTagEndPos
                : 0;
            const searchLine = line.substring(searchStart);

            let pos = 0;
            while (pos < searchLine.length) {
                const openMatch = searchLine.substring(pos).match(openingRegex);
                const closeMatch = searchLine.substring(pos).match(closingRegex);

                const openIndex = openMatch ? pos + (openMatch.index ?? -1) : -1;
                const closeIndex = closeMatch ? pos + (closeMatch.index ?? -1) : -1;

                if (closeIndex >= 0 && (openIndex < 0 || closeIndex < openIndex)) {
                    depth--;
                    if (depth === 0) {
                        const absStart = searchStart + closeIndex;
                        const absEnd = absStart + closeMatch![0].length;
                        return {
                            lineIndex: i,
                            startPos: absStart,
                            endPos: absEnd,
                            content: closeMatch![0].slice(1, -1).trim()
                        };
                    }
                    pos = closeIndex + closeMatch![0].length;
                } else if (openIndex >= 0) {
                    depth++;
                    pos = openIndex + openMatch![0].length;
                } else {
                    break;
                }
            }
        }

        return null;
    }

    /**
     * Parses EE tag attributes while preserving quoted values and assignments
     *
     * @param tagContent - The content inside the EE tag braces
     * @returns Object containing tag name and array of attributes
     */
    private parseEETagAttributes(tagContent: string): { tagName: string; attributes: string[] } {
        const attributes: string[] = [];

        // Split by spaces but preserve quoted values and attribute assignments
        const parts = this.splitPreservingQuotesAndAssignments(tagContent);

        // First part is the tag name, rest are attributes
        const tagName = parts[0] || '';

        for (let i = 1; i < parts.length; i++) {
            const trimmed = parts[i].trim();
            if (trimmed) {
                attributes.push(trimmed);
            }
        }

        return { tagName, attributes };
    }

    /**
     * Split string preserving quoted values and attribute assignments
     * @param str String to split
     * @returns Array of parts
     */
    private splitPreservingQuotesAndAssignments(str: string): string[] {
        const parts: string[] = [];
        let current = '';
        let inQuotes = false;
        let quoteChar = '';
        let inAssignment = false;

        for (let i = 0; i < str.length; i++) {
            const char = str[i];

            if (!inQuotes && (char === '"' || char === "'")) {
                inQuotes = true;
                quoteChar = char;
                current += char;
            } else if (inQuotes && char === quoteChar) {
                inQuotes = false;
                quoteChar = '';
                current += char;
                // If we were in an assignment and just closed quotes, we're done
                if (inAssignment) {
                    inAssignment = false;
                }
            } else if (!inQuotes && char === '=') {
                // This is an assignment operator, keep it with current part
                current += char;
                inAssignment = true;
            } else if (!inQuotes && char === ' ') {
                if (inAssignment) {
                    // We're in an assignment, keep the space
                    current += char;
                } else {
                    // Check if the next non-space character is =
                    const remaining = str.substring(i + 1).trim();
                    if (remaining.startsWith('=')) {
                        // This space is before an assignment, keep it
                        current += char;
                    } else {
                        // Regular space separator
                if (current.trim()) {
                    parts.push(current.trim());
                    current = '';
                        }
                    }
                }
            } else {
                current += char;
            }
        }

        if (current.trim()) {
            parts.push(current.trim());
        }

        return parts;
    }

    /**
     * Check if a position is inside an HTML or EE comment.
     * Scans from the start of the line to the given position.
     *
     * @param line - The line content
     * @param position - Position to check
     * @param startInHTMLComment - Whether we're inside HTML comment at line start (from previous lines)
     * @param startInEEComment - Whether we're inside EE comment at line start (from previous lines)
     * @returns True if position is inside a comment
     */
    private isInsideCommentAtPosition(
        line: string,
        position: number,
        startInHTMLComment: boolean,
        startInEEComment: boolean
    ): boolean {
        let inHTML = startInHTMLComment;
        let inEE = startInEEComment;
        let i = 0;
        while (i < position && i < line.length) {
            if (line.substring(i).startsWith('<!--')) {
                inHTML = true;
                i += 4;
            } else if (line.substring(i).startsWith('-->')) {
                inHTML = false;
                i += 3;
            } else if (line.substring(i).startsWith('{!--')) {
                inEE = true;
                i += 4;
            } else if (line.substring(i).startsWith('--}')) {
                inEE = false;
                i += 3;
            } else {
                i++;
            }
        }
        return inHTML || inEE;
    }

    /**
     * Update comment state by scanning a line. Returns the state at the end of the line.
     */
    private updateCommentState(
        line: string,
        inHTMLComment: boolean,
        inEEComment: boolean
    ): { inHTMLComment: boolean; inEEComment: boolean } {
        let i = 0;
        while (i < line.length) {
            if (line.substring(i).startsWith('<!--')) {
                inHTMLComment = true;
                i += 4;
            } else if (line.substring(i).startsWith('-->')) {
                inHTMLComment = false;
                i += 3;
            } else if (line.substring(i).startsWith('{!--')) {
                inEEComment = true;
                i += 4;
            } else if (line.substring(i).startsWith('--}')) {
                inEEComment = false;
                i += 3;
            } else {
                i++;
            }
        }
        return { inHTMLComment, inEEComment };
    }

    /**
     * Update PHP block state by scanning a line. Returns whether we're inside PHP at end of line.
     */
    private updatePHPState(line: string, inPHP: boolean): boolean {
        let i = 0;
        while (i < line.length) {
            if (line.substring(i).startsWith('<?php') || line.substring(i).startsWith('<?=')) {
                inPHP = true;
                i += (line.substring(i).startsWith('<?=') ? 3 : 5);
            } else if (line.substring(i).startsWith('<?')) {
                inPHP = true;
                i += 2;
            } else if (line.substring(i).startsWith('?>')) {
                inPHP = false;
                i += 2;
            } else {
                i++;
            }
        }
        return inPHP;
    }

    /**
     * Check if a position is inside a PHP block on this line.
     */
    private isInsidePHPAtPosition(line: string, position: number, startInPHP: boolean): boolean {
        let inPHP = startInPHP;
        let i = 0;
        while (i < position && i < line.length) {
            if (line.substring(i).startsWith('<?php') || line.substring(i).startsWith('<?=')) {
                inPHP = true;
                i += (line.substring(i).startsWith('<?=') ? 3 : 5);
            } else if (line.substring(i).startsWith('<?')) {
                inPHP = true;
                i += 2;
            } else if (line.substring(i).startsWith('?>')) {
                inPHP = false;
                i += 2;
            } else {
                i++;
            }
        }
        return inPHP;
    }

    /**
     * Calculate proper indentation based on surrounding context
     * @param lines All lines in the document
     * @param currentLineIndex Current line index
     * @param indentChar Character(s) to use for indentation
     * @returns Proper indentation string
     */
    private calculateContextIndentation(lines: string[], currentLineIndex: number, indentChar: string, tabSize: number): string {
        for (let i = currentLineIndex - 1; i >= 0; i--) {
            const line = lines[i];
            const trimmedLine = line.trim();

            if (!trimmedLine || trimmedLine.startsWith('<!--')) {
                continue;
            }

            if (this.isOpeningEEBlock(trimmedLine)) {
                const blockIndent = line.substring(0, line.length - line.trimStart().length);
                return this.normalizeIndent(blockIndent, indentChar, tabSize) + indentChar;
            }

            if (this.isOpeningHTMLTag(trimmedLine)) {
                const htmlIndent = line.substring(0, line.length - line.trimStart().length);
                return this.normalizeIndent(htmlIndent, indentChar, tabSize) + indentChar;
            }

            if (trimmedLine) {
                const baseIndent = line.substring(0, line.length - line.trimStart().length);
                return this.normalizeIndent(baseIndent, indentChar, tabSize);
            }
        }

        return '';
    }

    /**
     * Check if a line contains an opening EE block
     * @param trimmedLine The trimmed line content
     * @returns True if it's an opening EE block
     */
    private isOpeningEEBlock(trimmedLine: string): boolean {
        // Check for various EE opening blocks
        const openingBlocks = [
            '{if ',
            '{if:',
            '{exp:',
            '{layout:',
            '{embed:',
            '{path:',
            '{route:',
            '{redirect:',
            '{related_entries',
            '{categories',
            '{paginate',
            '{feed_items',
            '{first_page',
            '{previous_page',
            '{page',
            '{next_page',
            '{last_page',
            '{pagination_links'
        ];

        return openingBlocks.some(block => trimmedLine.startsWith(block));
    }

    /**
     * Check if a line contains an opening HTML tag
     * @param trimmedLine The trimmed line content
     * @returns True if it's an opening HTML tag
     */
    private isOpeningHTMLTag(trimmedLine: string): boolean {
        // Check for HTML opening tags (not self-closing)
        const htmlOpeningTags = [
            '<div',
            '<section',
            '<article',
            '<header',
            '<footer',
            '<main',
            '<aside',
            '<nav',
            '<ul',
            '<ol',
            '<li',
            '<p',
            '<h1',
            '<h2',
            '<h3',
            '<h4',
            '<h5',
            '<h6',
            '<form',
            '<fieldset',
            '<table',
            '<thead',
            '<tbody',
            '<tr',
            '<td',
            '<th'
        ];

        return htmlOpeningTags.some(tag => trimmedLine.startsWith(tag) && !trimmedLine.endsWith('/>'));
    }


    /**
     * Check if content appears to be already formatted (multi-line EE tag with attributes on separate lines).
     * When true, we preserve the original indentation instead of recalculating.
     */
    private isAlreadyFormattedContent(lines: string[], start: number, end: number): boolean {
        for (let i = start; i < end; i++) {
            const trimmed = lines[i].trim();
            if (!trimmed) {continue;}
            // Line that's just opening tag (no attributes, no closing }) - start of multi-line formatted block
            if (/^\{[a-zA-Z0-9_:]+\s*$/.test(trimmed) && !trimmed.includes('}')) {
                return true;
            }
        }
        return false;
    }

    /**
     * Parse HTML structure and return indentation levels for each line
     * Handles both HTML tags and EE blocks (if, exp:, etc.) for correct nesting
     *
     * @param lines All lines in the document
     * @param startLine Start line index (inclusive)
     * @param endLine End line index (exclusive)
     * @returns Map of line index to indentation level
     */
    private parseHTMLStructure(lines: string[], startLine: number, endLine: number): Map<number, number> {
        const indentMap = new Map<number, number>();
        const tagStack: Array<{ tagName: string; lineIndex: number; indentLevel: number }> = [];
        const eeTagStack: Array<{ tagName: string; lineIndex: number; indentLevel: number }> = [];
        let currentIndentLevel = 0;
        let inEEComment = false;
        let previousLineIncompleteHTML = false;
        let previousLineIndentLevel = 0;

        for (let i = startLine; i < endLine; i++) {
            const line = lines[i];
            const trimmedLine = line.trim();

            if (!trimmedLine) {
                indentMap.set(i, currentIndentLevel);
                continue;
            }

            // Track multi-line EE comments - don't parse structure inside
            if (trimmedLine.startsWith('{!--')) {
                inEEComment = !trimmedLine.includes('--}');
                indentMap.set(i, currentIndentLevel);
                previousLineIncompleteHTML = false;
                previousLineIndentLevel = currentIndentLevel;
                continue;
            }
            if (inEEComment) {
                inEEComment = !trimmedLine.includes('--}');
                indentMap.set(i, currentIndentLevel);
                previousLineIncompleteHTML = false;
                previousLineIndentLevel = currentIndentLevel;
                continue;
            }

            // HTML comments - use current level, don't affect structure
            if (trimmedLine.startsWith('<!--')) {
                indentMap.set(i, currentIndentLevel);
                previousLineIncompleteHTML = false;
                previousLineIndentLevel = currentIndentLevel;
                continue;
            }

            // if:else and if:elseif - same indent as the matching {if}, don't change stack
            if (trimmedLine.startsWith('{if:else}') || trimmedLine.startsWith('{if:elseif')) {
                const matchingIf = [...eeTagStack].reverse().find(s => s.tagName === 'if');
                indentMap.set(i, matchingIf ? matchingIf.indentLevel : currentIndentLevel);
                previousLineIncompleteHTML = false;
                previousLineIndentLevel = indentMap.get(i)!;
                continue;
            }

            // Check for closing EE tags - process ALL on the line (e.g. {/if}</a> or multiple closures)
            let eeLine = trimmedLine;
            let eeHandled = false;
            while (eeLine.length > 0) {
                const closingEETag = this.matchClosingEETag(eeLine);
                if (!closingEETag) { break; }
                const closeMatch = eeLine.match(/^\s*\{\s*\/([^}]+)\}/);
                if (!closeMatch) { break; }
                eeLine = eeLine.substring(closeMatch[0].length).trim();

                for (let j = eeTagStack.length - 1; j >= 0; j--) {
                    if (eeTagStack[j].tagName === closingEETag) {
                        indentMap.set(i, eeTagStack[j].indentLevel);
                        currentIndentLevel = eeTagStack[j].indentLevel;
                        eeTagStack.splice(j, 1);
                        if (tagStack.length > 0) {
                            const htmlContentLevel = tagStack[tagStack.length - 1].indentLevel + 1;
                            currentIndentLevel = Math.max(currentIndentLevel, htmlContentLevel);
                        }
                        eeHandled = true;
                        break;
                    }
                }
                if (!eeHandled) { break; }
                eeHandled = false;
            }
            let afterEERem = eeLine.trim();
            // If remainder has HTML closings (e.g. {/exp:channel:entries} </ul>), process them
            if (trimmedLine.match(/\{\s*\//) && afterEERem.startsWith('</')) {
                while (afterEERem.startsWith('</')) {
                    const closeMatch = afterEERem.match(/^<\/([^\s>]+)/);
                    if (!closeMatch) { break; }
                    const tagName = closeMatch[1].toLowerCase();
                    const tagEnd = afterEERem.indexOf('>');
                    if (tagEnd < 0) { break; }
                    afterEERem = afterEERem.substring(tagEnd + 1).trim();
                    let popped = false;
                    for (let j = tagStack.length - 1; j >= 0; j--) {
                        if (tagStack[j].tagName.toLowerCase() === tagName) {
                            indentMap.set(i, tagStack[j].indentLevel);
                            currentIndentLevel = tagStack[j].indentLevel;
                            tagStack.splice(j, 1);
                            popped = true;
                            break;
                        }
                    }
                    if (!popped) { break; }
                }
            }
            if (trimmedLine.match(/\{\s*\//) && !afterEERem.match(/[\{<]/)) {
                previousLineIncompleteHTML = false;
                previousLineIndentLevel = currentIndentLevel;
                continue;
            }

            // Standalone } - closing brace of multi-line EE opening tag (e.g. {exp:tag\n  attr\n})
            // Should align with the opening, not the attributes
            if (/^\s*\}\s*$/.test(trimmedLine) && eeTagStack.length > 0) {
                indentMap.set(i, eeTagStack[eeTagStack.length - 1].indentLevel);
                previousLineIncompleteHTML = false;
                previousLineIndentLevel = indentMap.get(i)!;
                continue;
            }

            // Process closing HTML tags BEFORE opening - </div> must pop the stack, not be mis-treated as self-contained
            let htmlRemaining = trimmedLine;
            if (htmlRemaining.startsWith('</')) {
                while (htmlRemaining.startsWith('</')) {
                    const closeMatch = htmlRemaining.match(/^<\/([^\s>]+)/);
                    if (!closeMatch) { break; }
                    const tagName = closeMatch[1].toLowerCase();
                    const tagEnd = htmlRemaining.indexOf('>');
                    if (tagEnd < 0) { break; }
                    htmlRemaining = htmlRemaining.substring(tagEnd + 1).trim();
                    let popped = false;
                    for (let j = tagStack.length - 1; j >= 0; j--) {
                        if (tagStack[j].tagName.toLowerCase() === tagName) {
                            indentMap.set(i, tagStack[j].indentLevel);
                            currentIndentLevel = tagStack[j].indentLevel;
                            tagStack.splice(j, 1);
                            popped = true;
                            break;
                        }
                    }
                    if (!popped) { break; }
                }
                // Process any EE closings in remainder (e.g. </div> {/exp:channel:entries})
                let eeRem = htmlRemaining;
                while (eeRem.length > 0) {
                    const closingEETag = this.matchClosingEETag(eeRem);
                    if (!closingEETag) { break; }
                    const eeCloseMatch = eeRem.match(/^\s*\{\s*\/([^}]+)\}/);
                    if (!eeCloseMatch) { break; }
                    eeRem = eeRem.substring(eeCloseMatch[0].length).trim();
                    let eePopped = false;
                    for (let j = eeTagStack.length - 1; j >= 0; j--) {
                        if (eeTagStack[j].tagName === closingEETag) {
                            indentMap.set(i, eeTagStack[j].indentLevel);
                            currentIndentLevel = eeTagStack[j].indentLevel;
                            eeTagStack.splice(j, 1);
                            if (tagStack.length > 0) {
                                currentIndentLevel = Math.max(currentIndentLevel, tagStack[tagStack.length - 1].indentLevel + 1);
                            }
                            eePopped = true;
                            break;
                        }
                    }
                    if (!eePopped) { break; }
                }
                previousLineIncompleteHTML = false;
                previousLineIndentLevel = indentMap.get(i) ?? currentIndentLevel;
                continue;
            }

            // When line STARTS with < (opening tag), process HTML structure - EE tags embedded in the
            // same line (e.g. <div {exp:...}>) should not override the HTML structure
            if (trimmedLine.startsWith('<') && !trimmedLine.startsWith('<!--')) {
                const tagName = this.extractTagName(trimmedLine);

                // Void elements and self-closing tags (e.g. <br />) don't increase indent
                const voidElements = ['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'];
                const isVoidElement = voidElements.includes(tagName.toLowerCase());
                const isSelfClosingAtStart = /^<[^>]+\/>/.test(trimmedLine);
                // Root document tags (html, !doctype) don't add indent; head/body children stay indented
                const documentStructureTags = ['html', '!doctype'];
                const isDocumentStructure = documentStructureTags.includes(tagName.toLowerCase());

                // Don't push: void, self-contained, or line that starts with self-closing tag
                if (isVoidElement || isSelfClosingAtStart || trimmedLine.includes('</' + tagName + '>')) {
                    indentMap.set(i, currentIndentLevel);
                    previousLineIncompleteHTML = false;
                } else if (!trimmedLine.includes('>')) {
                    indentMap.set(i, currentIndentLevel);
                    if (!isVoidElement) {
                        tagStack.push({
                            tagName,
                            lineIndex: i,
                            indentLevel: currentIndentLevel
                        });
                        if (!isDocumentStructure) { currentIndentLevel++; }
                    }
                    previousLineIncompleteHTML = true;
                    previousLineIndentLevel = currentIndentLevel - (isVoidElement ? 0 : isDocumentStructure ? 0 : 1);
                } else {
                    indentMap.set(i, currentIndentLevel);
                    tagStack.push({
                        tagName,
                        lineIndex: i,
                        indentLevel: currentIndentLevel
                    });
                    if (!isDocumentStructure) { currentIndentLevel++; }
                    previousLineIncompleteHTML = false;
                }
                continue;
            }

            // Check for opening EE block ({if }, {exp:}, etc.) - only when line doesn't start with <
            const openingEETag = this.matchOpeningEETag(trimmedLine);
            if (openingEETag) {
                indentMap.set(i, currentIndentLevel);
                eeTagStack.push({
                    tagName: openingEETag,
                    lineIndex: i,
                    indentLevel: currentIndentLevel
                });
                currentIndentLevel++;
                previousLineIncompleteHTML = false;
                previousLineIndentLevel = currentIndentLevel - 1;
                continue;
            }

            // HTML attribute continuation - line looks like attr="value" (multi-line tag)
            // Per HTML5 style: attributes indent one level from the opening tag
            const looksLikeHtmlAttr = /^\s*[a-zA-Z][a-zA-Z0-9_:-]*\s*=/.test(trimmedLine);
            const prevIdx = this.findPreviousNonEmptyLine(lines, i);
            const prevTrimmed = prevIdx >= 0 ? lines[prevIdx].trim() : '';
            const prevWasIncompleteTag = prevTrimmed.startsWith('<') && !prevTrimmed.startsWith('</') && !prevTrimmed.includes('>');
            const inMultiLineTag = previousLineIncompleteHTML || (prevIdx >= 0 && prevWasIncompleteTag);
            if (looksLikeHtmlAttr && inMultiLineTag) {
                // All attributes align at opening-tag level + 1
                const openingTagLevel = prevWasIncompleteTag && indentMap.has(prevIdx)
                    ? indentMap.get(prevIdx)! : previousLineIndentLevel;
                indentMap.set(i, openingTagLevel + 1);
                if (trimmedLine.includes('>')) {
                    previousLineIncompleteHTML = false;
                } else {
                    previousLineIncompleteHTML = true;
                    previousLineIndentLevel = openingTagLevel; // keep at opening level for next attr
                }
                continue;
            }
            // Line that closes a multi-line tag: /> or > only - align with opening tag
            if (previousLineIncompleteHTML && /^\s*\/?\s*>\s*$/.test(trimmedLine)) {
                indentMap.set(i, previousLineIndentLevel);
                previousLineIncompleteHTML = false;
                previousLineIndentLevel = previousLineIndentLevel;
                continue;
            }
            // Content immediately after {if:else} or {if:elseif} should align with content after {if}
            // (e.g. {title} should match {page_alt_title} indent)
            const prevNonEmpty = this.findPreviousNonEmptyLine(lines, i);
            if (prevNonEmpty >= 0) {
                const prevTrimmed = lines[prevNonEmpty].trim();
                if ((prevTrimmed.startsWith('{if:else}') || prevTrimmed.startsWith('{if:elseif')) &&
                    eeTagStack.some(s => s.tagName === 'if')) {
                    const matchingIf = [...eeTagStack].reverse().find(s => s.tagName === 'if');
                    if (matchingIf) {
                        indentMap.set(i, matchingIf.indentLevel + 1);
                        previousLineIncompleteHTML = false;
                        previousLineIndentLevel = matchingIf.indentLevel + 1;
                        continue;
                    }
                }
            }

            // For other content (text, comments, EE tags that aren't block openers/closers), maintain current level
            indentMap.set(i, currentIndentLevel);
            previousLineIncompleteHTML = false;

            // Update for next iteration (when we didn't set previousLineIncompleteHTML above)
            if (!indentMap.has(i)) {
                previousLineIndentLevel = currentIndentLevel;
            } else {
                previousLineIndentLevel = indentMap.get(i)!;
            }
        }

        return indentMap;
    }

    /**
     * Match opening EE block and return tag name if found
     * e.g. "{if count == 1}" -> "if", "{exp:channel:categories ...}" -> "exp:channel:categories"
     * Excludes {if:else} and {if:elseif} - they don't open new blocks
     * Excludes self-contained tags (layout:set, redirect:, path:, etc.) - they have no closing tag
     */
    private matchOpeningEETag(trimmedLine: string): string | null {
        if (!this.isOpeningEEBlock(trimmedLine)) {
            return null;
        }
        // Exclude if:else and if:elseif - they're alternatives within an if block, not new blocks
        if (trimmedLine.startsWith('{if:else}') || trimmedLine.startsWith('{if:elseif')) {
            return null;
        }
        // Exclude self-contained EE tags that have no closing pair
        if (this.isSelfContainedEETag(trimmedLine)) {
            return null;
        }
        // Extract tag name: from { to first space or }
        const match = trimmedLine.match(/^\{([^}\s]+(?::[^}\s]+)*)/);
        return match ? match[1] : null;
    }

    /**
     * Tags that don't have a closing pair - don't push to indent stack
     */
    private isSelfContainedEETag(trimmedLine: string): boolean {
        const selfContained = [
            '{layout:set',
            '{layout=',
            '{layout"',
            '{layout "',
            '{redirect:',
            '{path:',
            '{path=',
            '{route:',
            '{route='
        ];
        return selfContained.some(p => trimmedLine.startsWith(p));
    }

    /**
     * Match closing EE tag and return tag name if found.
     * Only matches when the line starts with the closing tag (avoids matching {/if} inside HTML).
     * e.g. "{/if}" -> "if", "{/exp:channel:categories}" -> "exp:channel:categories"
     */
    private matchClosingEETag(trimmedLine: string): string | null {
        const match = trimmedLine.match(/^\s*\{\s*\/([^}]+)\}/);
        return match ? match[1].trim() : null;
    }

    /**
     * Find the index of the previous non-empty line before lineIndex.
     * @returns Line index or -1 if none
     */
    private findPreviousNonEmptyLine(lines: string[], lineIndex: number): number {
        for (let j = lineIndex - 1; j >= 0; j--) {
            if (lines[j].trim()) { return j; }
        }
        return -1;
    }

    /**
     * Extract tag name from HTML tag
     * @param tag The HTML tag string
     * @returns Tag name
     */
    private extractTagName(tag: string): string {
        // Remove < and > or />
        const cleanTag = tag.replace(/^<\/?/, '').replace(/\/?>$/, '');
        // Extract tag name (before any attributes or spaces)
        const match = cleanTag.match(/^([^\s>]+)/);
        return match ? match[1] : cleanTag;
    }

    /**
     * Process nested EE tags within content lines
     * @param contentLines Array of content lines
     * @param indentChar Character(s) to use for indentation
     * @param wrapAttributes Wrap attributes setting
     * @returns Processed content lines with formatted EE tags
     */
    private processNestedEETags(contentLines: string[], indentChar: string, tabSize: number, wrapAttributes: string): string[] {
        const processedLines: string[] = [];
        let i = 0;

        while (i < contentLines.length) {
            const line = contentLines[i];
            const eeTagMatch = this.findEETag(line);

            if (eeTagMatch) {
                // Create a mock lines array for the nested processing
                const mockLines = contentLines.slice(i);
                const mockStartIndex = 0;

                const result = this.formatEETag(
                    eeTagMatch,
                    mockLines,
                    mockStartIndex,
                    indentChar,
                    tabSize,
                    wrapAttributes
                );

                if (result.formattedLines.length > 1) {
                    // Check if this is a paired tag
                    const { tagName } = this.parseEETagAttributes(eeTagMatch.content);
                    const closingTagInfo = this.findClosingTag(tagName, mockLines, mockStartIndex, eeTagMatch.endPos);

                    if (closingTagInfo) {
                        // Add the formatted lines
                        processedLines.push(...result.formattedLines);
                        // Skip the lines that were processed
                        i += closingTagInfo.lineIndex - mockStartIndex + 1;
                    } else {
                        // Single-line tag
                        processedLines.push(...result.formattedLines);
                        i++;
                    }
                } else {
                    processedLines.push(line);
                    i++;
                }
            } else {
                processedLines.push(line);
                i++;
            }
        }

        return processedLines;
    }
}

