import { useQuery } from '@tanstack/react-query';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from '@/contexts/AuthContext';

const billers = [
  { name: 'ZESCO', code: 'ZESCO', category: 'electricity', icon: '⚡' },
  { name: 'Lusaka Water', code: 'LWSC', category: 'water', icon: '💧' },
  { name: 'MTN Airtime', code: 'MTN_AIR', category: 'airtime', icon: '📱' },
  { name: 'Airtel Airtime', code: 'AIRTEL_AIR', category: 'airtime', icon: '📱' },
  { name: 'Zamtel Airtime', code: 'ZAMTEL_AIR', category: 'airtime', icon: '📱' },
  { name: 'DStv', code: 'DSTV', category: 'tv', icon: '📺' },
  { name: 'GOtv', code: 'GOTV', category: 'tv', icon: '📺' },
  { name: 'TopStar', code: 'TOPSTAR', category: 'tv', icon: '📺' },
  { name: 'Zamtel Internet', code: 'ZAMTEL_NET', category: 'internet', icon: '🌐' },
  { name: 'MTN Data', code: 'MTN_DATA', category: 'internet', icon: '🌐' },
];

export const useBillPayments = () => {
  const { user } = useAuth();

  const payments = useQuery({
    queryKey: ['bill-payments', user?.id],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('bill_payments')
        .select('*')
        .eq('user_id', user!.id)
        .order('created_at', { ascending: false });
      if (error) throw error;
      return data;
    },
    enabled: !!user,
  });

  // NO pay mutation: there is no biller integration connected yet
  // (Lenco bill-pay permission pending, probed 2026-12-15). The old
  // payBill debited the wallet and recorded 'completed' without
  // settling with any biller — removed so no code path can take
  // money for a bill that is never paid. See docs/bill-pay-design.md.
  return { payments, billers };
};
