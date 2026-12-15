import { toUserFacingError } from "@/utils/userFacingError";
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from '@/contexts/AuthContext';
import { toast } from 'sonner';

export interface BnplPlan {
  id: string;
  user_id: string;
  total_amount: number;
  installment_amount: number;
  installments_total: number;
  installments_paid: number;
  currency: string;
  next_payment_date: string | null;
  status: string;
  merchant_name: string | null;
  description: string | null;
  created_at: string;
}

export interface BnplAutoDebit {
  id: string;
  status: string;
  next_run_at: string;
}

export const useBnpl = () => {
  const { user } = useAuth();
  const queryClient = useQueryClient();

  const { data: plans = [], isLoading } = useQuery({
    queryKey: ['bnpl-plans', user?.id],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('bnpl_plans')
        .select('*')
        .eq('user_id', user!.id)
        .order('created_at', { ascending: false });
      if (error) throw error;
      return data as BnplPlan[];
    },
    enabled: !!user?.id,
  });

  // Auto-debit schedules linked to BNPL plans (via metadata.bnpl_plan_id)
  const { data: autoDebits = [] } = useQuery({
    queryKey: ['bnpl-autodebits', user?.id],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('scheduled_payments')
        .select('id, status, next_run_at, metadata')
        .eq('user_id', user!.id)
        .neq('status', 'deleted');
      if (error) throw error;
      return (data || []) as Array<BnplAutoDebit & { metadata: { bnpl_plan_id?: string } }>;
    },
    enabled: !!user?.id,
  });

  const autoDebitByPlan: Record<string, BnplAutoDebit> = {};
  for (const s of autoDebits) {
    const planId = s.metadata?.bnpl_plan_id;
    if (planId && (s.status === 'active' || s.status === 'paused')) {
      autoDebitByPlan[planId] = { id: s.id, status: s.status, next_run_at: s.next_run_at };
    }
  }

  const activePlans = plans.filter((p) => p.status === 'active');
  const totalOwed = activePlans.reduce(
    (sum, p) => sum + (p.installments_total - p.installments_paid) * p.installment_amount,
    0
  );

  /**
   * Pay the next installment — REFUSED (anti-fake audit 2026-12-15).
   * BNPL merchants are external and no merchant settlement rail is
   * connected: the old path debited the user via a null-recipient
   * atomic-transfer, credited nobody, and marked the installment
   * paid. Until a real merchant payout rail exists, refuse plainly
   * and take no money. atomic-transfer also refuses server-side.
   */
  const payInstallment = useMutation({
    mutationFn: async (_plan: BnplPlan) => {
      throw new Error(
        'Buy Now Pay Later merchant payments are not connected yet, so this installment cannot be paid through BMaGlass Pay. No money was taken.',
      );
    },
    onError: (err: Error) => toast.error(toUserFacingError(err)),
  });

  /**
   * Enable auto-debit — REFUSED for the same reason: a schedule
   * pointing at an external merchant cannot collect anything, and
   * promising automatic collection would be a fake success.
   */
  const enableAutoDebit = useMutation({
    mutationFn: async (_plan: BnplPlan) => {
      throw new Error(
        'Auto-debit is not available for Buy Now Pay Later yet — merchant payments are not connected, so nothing would be collected. No schedule was created.',
      );
    },
    onError: (err: Error) => toast.error(toUserFacingError(err)),
  });

  /** Disable auto-debit: pauses the linked scheduled payment. */
  const disableAutoDebit = useMutation({
    mutationFn: async (planId: string) => {
      const schedule = autoDebitByPlan[planId];
      if (!schedule) throw new Error('No auto-debit schedule found');
      const { error } = await supabase
        .from('scheduled_payments')
        .update({ status: 'paused', updated_at: new Date().toISOString() })
        .eq('id', schedule.id);
      if (error) throw error;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['bnpl-autodebits'] });
      toast.success('Auto-debit disabled');
    },
    onError: (err: Error) => toast.error(toUserFacingError(err)),
  });

  return {
    plans,
    activePlans,
    totalOwed,
    isLoading,
    autoDebitByPlan,
    payInstallment,
    enableAutoDebit,
    disableAutoDebit,
  };
};
