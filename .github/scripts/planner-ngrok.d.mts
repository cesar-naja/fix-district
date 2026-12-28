import type { BrowserContext } from '@playwright/test';

export function ngrokHostname(url: string, host: string): string;
export function prepareNgrokBrowser(context: BrowserContext, endpoint: string, host?: string): Promise<void>;
