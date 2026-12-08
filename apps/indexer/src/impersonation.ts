/**
 * Flags launches whose name or symbol could pass for a listed stock token. The check is
 * deliberately cheap and local: it runs inside the launch's database transaction.
 *
 * Both texts are folded to lowercase ASCII alphanumerics (compatibility forms such as
 * fullwidth letters fold to ASCII, accents are dropped, everything else is a separator). A text
 * matches a listing when:
 * - the whole text, or one of its words, is the ticker or the ticker followed by `on` (the Ondo
 *   symbol form): `NVDA`, `nvda on`, `N.V.D.A`;
 * - the whole text, or one of its words, starts with the company word, the first word of the
 *   listing's full name with three or more letters: `NVIDIA Moon`, `NvidiaInu`.
 * Tickers must match a word exactly because they are short and occur inside ordinary words
 * (`COIN` in `bitcoin`); company names are distinctive enough to match as a prefix.
 */
import type { StockAsset } from '@starkets/chain';
import { type DbTx, tokens } from '@starkets/db';
import { eq } from 'drizzle-orm';
import { addTokenFlag } from './token-flags.ts';

/** What the check needs from a listing; `StockAsset` and the unenrolled `StockConfig` fit. */
export type ListedStock = Pick<StockAsset, 'ticker' | 'fullName'>;

function fold(text: string): string {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
}

const alphanumerics = (text: string): string => fold(text).replace(/[^a-z0-9]/g, '');
const words = (text: string): string[] =>
  fold(text)
    .split(/[^a-z0-9]+/)
    .filter((w) => w !== '');

/** The first word of `fullName` with three or more letters, folded; undefined if none. */
export function companyWord(fullName: string): string | undefined {
  for (const raw of fullName.split(/\s+/)) {
    const word = alphanumerics(raw);
    if (word.replace(/[0-9]/g, '').length >= 3) return word;
  }
  return undefined;
}

export function nameMatchesListedStock(
  name: string,
  symbol: string,
  stocks: readonly ListedStock[],
): boolean {
  const texts = [name, symbol].map((t) => ({ whole: alphanumerics(t), words: words(t) }));
  for (const stock of stocks) {
    const ticker = alphanumerics(stock.ticker);
    const tickerForms = ticker === '' ? [] : [ticker, `${ticker}on`];
    const company = companyWord(stock.fullName);
    for (const t of texts) {
      const candidates = [t.whole, ...t.words];
      if (candidates.some((c) => tickerForms.includes(c))) return true;
      if (company !== undefined && candidates.some((c) => c.startsWith(company))) return true;
    }
  }
  return false;
}

/**
 * The launch hook (`HandlerDeps.onTokenLaunched`): flags `impersonation_risk` on the row the
 * launch handler just added. Database work only, as the hook's contract requires.
 */
export function createImpersonationCheck(
  stocks: readonly ListedStock[],
): (tx: DbTx, token: string) => Promise<void> {
  return async (tx, token) => {
    const [row] = await tx
      .select({ name: tokens.name, symbol: tokens.symbol })
      .from(tokens)
      .where(eq(tokens.address, token));
    if (row !== undefined && nameMatchesListedStock(row.name, row.symbol, stocks)) {
      await addTokenFlag(tx, token, 'impersonation_risk');
    }
  };
}
