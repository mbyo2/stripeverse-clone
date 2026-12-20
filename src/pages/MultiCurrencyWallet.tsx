import React, { useState } from 'react';
import { ScopeBadge } from "@/components/ScopeBadge";
import { Link } from 'react-router';
import Header from '@/components/Header';
import { CurrencyWalletSkeleton } from "@/components/ui/skeletons";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Badge } from '@/components/ui/badge';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Wallet, Plus, ArrowLeftRight, TrendingUp, Globe } from 'lucide-react';
import { useMultiCurrencyWallets, useCreateWallet, useConvertCurrency, useConversionHistory, useExchangeRates } from '@/hooks/useMultiCurrency';
import { useFeatureVisibility, useHasReceivingAccounts } from "@/hooks/useFeatureVisibility";
import { useAccount } from '@/contexts/AccountContext';
import { resolveExchangeRate } from '@/utils/exchangeRates';
import { useCurrency } from '@/contexts/CurrencyContext';
import ConvertedAmount from '@/components/ConvertedAmount';
import { format } from 'date-fns';
import CustodialUsdtCard from '@/components/wallet/CustodialUsdtCard';

const CURRENCIES = [
  { code: 'ZMW', name: 'Zambian Kwacha', flag: '🇿🇲', symbol: 'K' },
  { code: 'USD', name: 'US Dollar', flag: '🇺🇸', symbol: '$' },
  { code: 'EUR', name: 'Euro', flag: '🇪🇺', symbol: '€' },
  { code: 'GBP', name: 'British Pound', flag: '🇬🇧', symbol: '£' },
  { code: 'ZAR', name: 'South African Rand', flag: '🇿🇦', symbol: 'R' },
  { code: 'NGN', name: 'Nigerian Naira', flag: '🇳🇬', symbol: '₦' },
  { code: 'KES', name: 'Kenyan Shilling', flag: '🇰🇪', symbol: 'KSh ' },
  { code: 'TZS', name: 'Tanzanian Shilling', flag: '🇹🇿', symbol: 'TSh ' },
  { code: 'BWP', name: 'Botswana Pula', flag: '🇧🇼', symbol: 'P' },
];

const MultiCurrencyWallet = () => {
  const { selectedAccountId, selectedAccountName } = useAccount();
  const { data: wallets, isLoading } = useMultiCurrencyWallets(selectedAccountId);
  const createWallet = useCreateWallet();
  const convertCurrency = useConvertCurrency();
  const { data: conversions } = useConversionHistory();
  const { canSee } = useFeatureVisibility();
  const hasReceivingAccounts = useHasReceivingAccounts();
  const showReceivingAccounts =
    canSee('receivingAccounts') || hasReceivingAccounts === true;
  const { data: exchangeRates } = useExchangeRates();
  const { currency: displayCurrency, convertAmount, formatInCurrency } = useCurrency();
  // All-wallets total in the display currency: each wallet converted
  // at the current rate, then summed. Null when any wallet has no
  // known rate — a mixed-unit sum is never shown.
  const totalDisplay = (() => {
    if (!wallets?.length) return null;
    let total = 0;
    for (const w of wallets) {
      const converted = convertAmount(Number(w.balance) || 0, w.currency);
      if (converted === null) return null;
      total += converted;
    }
    return total;
  })();
  const [addOpen, setAddOpen] = useState(false);
  const [convertOpen, setConvertOpen] = useState(false);
  const [newCurrency, setNewCurrency] = useState('');
  const [convertForm, setConvertForm] = useState({ from_wallet: '', to_wallet: '', amount: '' });

  const existingCurrencies = wallets?.map(w => w.currency) || [];
  const availableCurrencies = CURRENCIES.filter(c => !existingCurrencies.includes(c.code));

  // Rates come from the exchange_rates table (kept current by the
  // fetch-exchange-rates job). Resolution mirrors the conversion RPC
  // exactly (see src/utils/exchangeRates.ts): live-window rows only —
  // including open-ended ones with valid_until NULL — latest first,
  // direct pair else inverse. A pair with no live rate cannot be
  // converted; there is no fallback rate.
  const getRate = (from: string, to: string): number | null =>
    resolveExchangeRate(exchangeRates, from, to);

  const getCurrencySymbol = (code: string): string =>
    getCurrencyInfo(code)?.symbol ?? `${code} `;

  const fromWallet = wallets?.find(w => w.id === convertForm.from_wallet);
  const toWallet = wallets?.find(w => w.id === convertForm.to_wallet);
  const rate = fromWallet && toWallet ? getRate(fromWallet.currency, toWallet.currency) : null;
  const convertedAmount = rate !== null ? Number(convertForm.amount) * rate : 0;

  const handleConvert = () => {
    if (!fromWallet || !toWallet || rate === null) return;
    convertCurrency.mutate({
      from_currency: fromWallet.currency, to_currency: toWallet.currency,
      from_amount: Number(convertForm.amount), exchange_rate: rate,
      from_wallet_id: fromWallet.id, to_wallet_id: toWallet.id,
    }, { onSuccess: () => { setConvertOpen(false); setConvertForm({ from_wallet: '', to_wallet: '', amount: '' }); } });
  };

  const getCurrencyInfo = (code: string) => CURRENCIES.find(c => c.code === code);

  return (
    <div className="min-h-screen flex flex-col bg-background">
      <Header />
      <main className="flex-1 pt-6 pb-16 px-4 sm:px-6 max-w-[1200px] mx-auto w-full">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-8">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-3">
              <h1 className="text-greeting">Multi-currency wallets</h1>
              <ScopeBadge feature="multiCurrency" />
            </div>
            <p className="text-muted-foreground">
              Hold and manage balances in multiple currencies
              {totalDisplay !== null && <> · Total {formatInCurrency(totalDisplay, displayCurrency)}</>}
              {selectedAccountId && <> · Viewing <span className="font-medium text-foreground">{selectedAccountName}</span></>}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Dialog open={convertOpen} onOpenChange={setConvertOpen}>
              <DialogTrigger asChild><Button variant="outline"><ArrowLeftRight className="h-4 w-4 mr-2" />Convert</Button></DialogTrigger>
              <DialogContent>
                <DialogHeader><DialogTitle>Convert Currency</DialogTitle></DialogHeader>
                <div className="space-y-4">
                  <div>
                    <Label>From Wallet</Label>
                    <Select value={convertForm.from_wallet} onValueChange={v => setConvertForm(p => ({ ...p, from_wallet: v }))}>
                      <SelectTrigger><SelectValue placeholder="Select source" /></SelectTrigger>
                      <SelectContent>
                        {wallets?.filter(w => w.id !== convertForm.to_wallet).map(w => (
                          <SelectItem key={w.id} value={w.id}>{getCurrencyInfo(w.currency)?.flag} {w.currency} — {getCurrencySymbol(w.currency)}{Number(w.balance).toLocaleString()}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div><Label>Amount</Label><Input type="number" value={convertForm.amount} onChange={e => setConvertForm(p => ({ ...p, amount: e.target.value }))} /></div>
                  <div>
                    <Label>To Wallet</Label>
                    <Select value={convertForm.to_wallet} onValueChange={v => setConvertForm(p => ({ ...p, to_wallet: v }))}>
                      <SelectTrigger><SelectValue placeholder="Select destination" /></SelectTrigger>
                      <SelectContent>
                        {wallets?.filter(w => w.id !== convertForm.from_wallet).map(w => (
                          <SelectItem key={w.id} value={w.id}>{getCurrencyInfo(w.currency)?.flag} {w.currency}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  {fromWallet && toWallet && convertForm.amount && rate !== null && (
                    <div className="p-4 rounded-lg bg-muted/50 space-y-2">
                      <div className="flex justify-between text-sm"><span className="text-muted-foreground">Exchange Rate</span><span>1 {fromWallet.currency} = {rate.toFixed(4)} {toWallet.currency}</span></div>
                      <div className="flex justify-between text-sm"><span className="text-muted-foreground">Fee</span><span>None</span></div>
                      <div className="flex justify-between font-semibold"><span>You receive</span><span>{convertedAmount.toFixed(2)} {toWallet.currency}</span></div>
                    </div>
                  )}
                  {fromWallet && toWallet && rate === null && (
                    <div className="p-4 rounded-lg bg-amber-500/10 border border-amber-500/30 text-sm text-amber-700">
                      No live exchange rate is available for {fromWallet.currency} → {toWallet.currency} right now, so this conversion can't be made.
                    </div>
                  )}
                  <Button onClick={handleConvert} disabled={convertCurrency.isPending || !convertForm.from_wallet || !convertForm.to_wallet || !convertForm.amount || rate === null} className="w-full">
                    {convertCurrency.isPending ? 'Converting...' : 'Convert Now'}
                  </Button>
                </div>
              </DialogContent>
            </Dialog>
            <Dialog open={addOpen} onOpenChange={setAddOpen}>
              <DialogTrigger asChild><Button><Plus className="h-4 w-4 mr-2" />Add Wallet</Button></DialogTrigger>
              <DialogContent>
                <DialogHeader><DialogTitle>Add Currency Wallet</DialogTitle></DialogHeader>
                <div className="space-y-4">
                  <div>
                    <Label>Currency</Label>
                    <Select value={newCurrency} onValueChange={setNewCurrency}>
                      <SelectTrigger><SelectValue placeholder="Select currency" /></SelectTrigger>
                      <SelectContent>
                        {availableCurrencies.map(c => <SelectItem key={c.code} value={c.code}>{c.flag} {c.code} — {c.name}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </div>
                  <Button onClick={() => { createWallet.mutate({ currency: newCurrency, accountId: selectedAccountId }, { onSuccess: () => { setAddOpen(false); setNewCurrency(''); } }); }} disabled={createWallet.isPending || !newCurrency} className="w-full">
                    {createWallet.isPending ? 'Creating...' : 'Create Wallet'}
                  </Button>
                </div>
              </DialogContent>
            </Dialog>
          </div>
        </div>

        <Tabs defaultValue="wallets">
          <TabsList><TabsTrigger value="wallets">Wallets</TabsTrigger><TabsTrigger value="history">Conversion History</TabsTrigger></TabsList>
          <TabsContent value="wallets" className="mt-6">
            <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
              {isLoading ? (
                <>
                  {[0, 1, 2].map((i) => (
                    <CurrencyWalletSkeleton key={i} />
                  ))}
                </>
              ) : wallets?.map(w => {
                const info = getCurrencyInfo(w.currency);
                return (
                  <Card key={w.id} className="relative overflow-hidden">
                    <div className="absolute top-0 right-0 text-6xl opacity-10 p-4">{info?.flag}</div>
                    <CardHeader className="pb-2">
                      <div className="flex items-center gap-2">
                        <span className="text-2xl">{info?.flag}</span>
                        <div>
                          <CardTitle className="text-lg">{w.currency}</CardTitle>
                          <CardDescription>{info?.name}</CardDescription>
                        </div>
                      </div>
                    </CardHeader>
                    <CardContent>
                      <p className="text-3xl font-bold mb-2">
                        <ConvertedAmount amount={Number(w.balance) || 0} baseCurrency={w.currency} />
                      </p>
                      <Badge variant={w.status === 'active' ? 'default' : 'secondary'}>{w.status}</Badge>
                    </CardContent>
                  </Card>
                );
              })}
              {availableCurrencies.length > 0 && (
                <Card className="border-dashed cursor-pointer hover:bg-muted/50 transition-colors" onClick={() => setAddOpen(true)}>
                  <CardContent className="pt-6 flex flex-col items-center justify-center h-full min-h-[160px]">
                    <Plus className="h-8 w-8 text-muted-foreground mb-2" />
                    <p className="text-muted-foreground font-medium">Add Currency</p>
                  </CardContent>
                </Card>
              )}
            </div>
          </TabsContent>
          <TabsContent value="history" className="mt-6">
            <div className="space-y-3">
              {conversions?.length === 0 ? (
                <Card><CardContent className="py-12 text-center text-muted-foreground">No conversions yet.</CardContent></Card>
              ) : conversions?.map(c => (
                <Card key={c.id}>
                  <CardContent className="pt-6 flex items-center justify-between">
                    <div className="flex items-center gap-3">
                      <ArrowLeftRight className="h-5 w-5 text-primary" />
                      <div>
                        <p className="font-medium">{Number(c.from_amount).toLocaleString()} {c.from_currency} → {Number(c.to_amount).toLocaleString()} {c.to_currency}</p>
                        <p className="text-xs text-muted-foreground">Rate: {Number(c.exchange_rate).toFixed(4)} • Fee: {Number(c.fee_amount || 0).toFixed(2)}</p>
                      </div>
                    </div>
                    <div className="text-right">
                      <Badge variant={c.status === 'completed' ? 'default' : 'secondary'}>{c.status}</Badge>
                      <p className="text-xs text-muted-foreground mt-1">{format(new Date(c.created_at), 'MMM d, HH:mm')}</p>
                    </div>
                  </CardContent>
                </Card>
              ))}
            </div>
          </TabsContent>
        </Tabs>

        <Card className="mt-6">
          <CardContent className="pt-6 flex flex-wrap items-center gap-3">
            <Wallet className="h-5 w-5 text-primary shrink-0" />
            <div className="flex-1 min-w-[220px]">
              <p className="font-medium">Custodial wallet — BTC · USDT · USDC · USD · ZMW</p>
              <p className="text-sm text-muted-foreground">
                One Binance-like account: deposit, withdraw and convert,
                with fees shown before you confirm and honest gates while
                custodial rails are opening.
              </p>
            </div>
            <Button asChild>
              <Link to="/wallet/custodial">Open custodial wallet</Link>
            </Button>
          </CardContent>
        </Card>

        <CustodialUsdtCard />

        {/* Receiving accounts follow the feature registry (CEO
            directive 2026-10-30): hidden while the feature is off,
            except for users who already hold receiving accounts —
            they keep the way in to their own details. */}
        {showReceivingAccounts && (
        <Card className="mt-6">
          <CardContent className="pt-6 flex flex-wrap items-center gap-3">
            <Globe className="h-5 w-5 text-primary shrink-0" />
            <div className="flex-1 min-w-[220px]">
              <p className="font-medium">Receiving accounts</p>
              <p className="text-sm text-muted-foreground">
                Get USD, EUR and GBP account details in your own name so
                clients abroad can pay you like a local transfer.
              </p>
            </div>
            <Button asChild variant="outline">
              <Link to="/receiving-accounts">View receiving accounts</Link>
            </Button>
          </CardContent>
        </Card>
        )}
      </main>
    </div>
  );
};

export default MultiCurrencyWallet;
