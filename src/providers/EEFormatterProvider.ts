import * as vscode from 'vscode';
import EEFormatterService from '../services/EEFormatterService';

export default class EEFormatterProvider {

    private static formatter: EEFormatterService;

    /**
     * Register the EE formatter provider
     * @param context VS Code extension context
     */
    public static register(context: vscode.ExtensionContext) {
        // Create formatter instance
        this.formatter = new EEFormatterService();

        // Register document formatting provider for HTML language
        const disposable = vscode.languages.registerDocumentFormattingEditProvider(
            'html',
            this.formatter
        );

        // Add to context subscriptions
        context.subscriptions.push(disposable);
    }
}
