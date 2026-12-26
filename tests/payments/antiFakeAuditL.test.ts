// Anti-fake audit L (2026-12-15): no fake/mock/simulated success,
// no debit without settlement, no invented claims. Source pins in
// the repo's established pattern for edge functions/pages vitest
// cannot execute.
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => fs.readFileSync(path.resolve(here, rel), "utf8");
const exists = (rel: string) => fs.existsSync(path.resolve(here, rel));

describe("debit without settlement is refused", () => {
  it("atomic-transfer: null recipient only for escrow_hold", () => {
    const fn = read("../../supabase/functions/atomic-transfer/index.ts");
    expect(fn).toContain('!to_user_id && reference_type !== "escrow_hold"');
    expect(fn).toContain("No money was taken");
  });

  it("bulk payments: unresolved external recipient fails, never invokes", () => {
    const hook = read("../../src/hooks/useBulkPayments.ts");
    expect(hook).toContain("if (!toUserId)");
    expect(hook).toContain("external bank disbursement is not connected");
    expect(hook).not.toContain("settle as to_user_id=null");
  });

  it("BNPL installment + auto-debit refuse instead of debiting into the void", () => {
    const hook = read("../../src/hooks/useBnpl.ts");
    expect(hook).toContain("merchant payments are not connected yet");
    expect(hook).not.toContain("functions.invoke('atomic-transfer'");
  });

  it("scheduled runner settles atomically or fails honestly — no fake completed row", () => {
    const fn = read("../../supabase/functions/process-scheduled-payments/index.ts");
    expect(fn).toContain("execute_atomic_transfer");
    expect(fn).toContain("find_transfer_recipient");
    expect(fn).toContain("assertAccountNotFrozen");
    expect(fn).toContain("scheduled:${payment.id}:${payment.next_run_at}");
    expect(fn).toContain("metadata: { ...(payment.metadata || {}), last_error: message }");
    expect(fn).not.toContain("from('transactions').insert");
  });

  it("virtual cards: no locally invented PAN, no funding an unspendable card", () => {
    const create = read("../../supabase/functions/create-virtual-card/index.ts");
    const refusal = create.indexOf("not connected to a card issuer yet");
    expect(refusal).toBeGreaterThan(-1);
    // Fix wave D: dead local-generation code deleted outright.
    expect(create).not.toContain("generate_card_number");
    expect(create).not.toContain('issuance: "local"');
    const fund = read("../../supabase/functions/fund-virtual-card/index.ts");
    expect(fund).toContain('card.provider === "mastercard"');
    expect(fund).toContain("No money was taken from your wallet");
  });

  it("unconfigured MoMo provider fails honestly, never sandbox-pending", () => {
    const providers = read("../../supabase/functions/_shared/momo-providers.ts");
    expect(providers).toContain("failureReason: 'provider_not_configured'");
    expect(providers).not.toContain("status: 'pending', sandbox: true");
  });
});

describe("fake success surfaces removed", () => {
  it("data-backup refuses; no mock backups, no random restore counts", () => {
    const fn = read("../../supabase/functions/data-backup/index.ts");
    expect(fn).toContain("not_configured");
    expect(fn).not.toContain("mockBackups");
    expect(fn).not.toContain("Math.random");
    const page = read("../../src/pages/BackupExport.tsx");
    expect(page).toContain("Backups are not connected yet");
    expect(exists("../../src/hooks/useBackupManager.ts")).toBe(false);
  });

  it("audit-manager export never claims a stored backup", () => {
    const fn = read("../../supabase/functions/audit-manager/index.ts");
    expect(fn).toContain("exported_not_stored");
    expect(fn).not.toContain("backup_id: `backup_${Date.now()}`");
  });

  it("dead fake surfaces deleted", () => {
    expect(exists("../../src/components/SecurityStatus.tsx")).toBe(false);
    expect(exists("../../src/config/environment.ts")).toBe(false);
    expect(exists("../../src/hooks/useStats.ts")).toBe(false);
    expect(exists("../../src/components/security/SecureCardViewer.tsx")).toBe(false);
  });

  it("compliance page: no invented score, no fake document acceptance/download", () => {
    const page = read("../../src/pages/Compliance.tsx");
    expect(page).not.toContain("Compliance Score");
    expect(page).not.toContain("handleDocumentAccept");
    expect(page).toContain("no licence or authorisation claimed, not in an approval process");
    expect(page).not.toContain("authorisation pending");
    expect(page).not.toContain("approval pending");
  });
});

describe("invented claims removed, legal copy truthful", () => {
  it("about: no 24/7, no USSD, no invented team/founding year", () => {
    const page = read("../../src/pages/About.tsx");
    expect(page).not.toContain("24/7");
    expect(page).not.toContain("USSD on feature phones");
    expect(page).not.toContain("Founded in 2023");
    expect(page).toContain("solo-founder");
  });

  it("terms: regulatory status, not-live list, USDT issuer/freeze, P2P risk", () => {
    const page = read("../../src/pages/TermsOfService.tsx");
    expect(page).toContain("holds no Bank of Zambia licence or authorisation today");
    expect(page).toContain("awaiting its guidance");
    expect(page).toContain("not in an authorisation approval process");
    expect(page).not.toContain("currently pending");
    expect(page).toContain("USDT is issued by Tether");
    expect(page).toContain("can freeze USDT");
    expect(page).toContain("Not live yet");
    expect(page).not.toContain("based on your subscription tier");
    expect(page).not.toContain("Mobile Money (instant)");
  });

  it("payment services: no invented USSD codes", () => {
    const page = read("../../src/pages/PaymentServices.tsx");
    expect(page).not.toContain("*305#");
    expect(page).toContain("No USSD code has");
  });

  it("aml screening: no invented coverage", () => {
    const page = read("../../src/pages/AmlScreening.tsx");
    expect(page).not.toContain("200+ countries");
    expect(page).toContain("no sanctions/PEP data provider is integrated");
  });

  it("crypto wallet + P2P carry risk disclosure", () => {
    expect(read("../../src/pages/CryptoWallet.tsx")).toContain("Tether can freeze USDT");
    expect(read("../../src/pages/P2PMarketplace.tsx")).toContain("never trade off-platform");
  });
});

describe("runtime sweep (CEO expansion)", () => {
  it("no beta banner, no demo account, balances never from localStorage", () => {
    expect(exists("../../src/components/BetaBanner.tsx")).toBe(false);
    const lastKnown = read("../../src/lib/selfcustody/lastKnown.ts");
    expect(lastKnown).toContain("Never key material");
    const wallet = read("../../src/pages/SelfCustodyWallet.tsx");
    expect(wallet).toContain("last known,");
  });
});
