import Header from "@/components/Header";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { Gauge, Clock, AlertTriangle, Shield } from "lucide-react";
import { ListPageSkeleton } from "@/components/ui/skeletons";
import PageErrorState from "@/components/PageErrorState";
import EmptyState from "@/components/ui/empty-state";
import { format } from "date-fns";

const ApiRateLimits = () => {
  const { user } = useAuth();

  const { data: rateLimits, isLoading, error, refetch } = useQuery({
    queryKey: ["rate-limits", user?.id],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("rate_limits")
        .select("*")
        .eq("identifier", user!.id)
        .order("window_start", { ascending: false })
        .limit(50);
      if (error) throw error;
      return data;
    },
    enabled: !!user,
  });

  // Denominators come only from real enforcement sources — never invented:
  //  - api_call: the user's plan limit from the tier_limits table
  //    (api_calls_per_hour), the same table subscription billing reads.
  // Auth actions (login, signup, …) are throttled by the auth server
  // itself, not by a number this page can show, so only their attempt
  // count is shown. Any other action likewise shows attempts only.
  const { data: apiCallLimit } = useQuery({
    queryKey: ["api-call-limit", user?.id],
    queryFn: async (): Promise<number | null> => {
      const { data: sub } = await supabase
        .from("subscribers")
        .select("subscription_tier")
        .eq("user_id", user!.id)
        .maybeSingle();
      if (!sub?.subscription_tier) return null;
      const { data: tier } = await supabase
        .from("tier_limits")
        .select("api_calls_per_hour")
        .eq("tier", sub.subscription_tier)
        .maybeSingle();
      return tier?.api_calls_per_hour ?? null;
    },
    enabled: !!user,
  });

  const limitFor = (action: string): number | undefined =>
    action === "api_call" ? apiCallLimit ?? undefined : undefined;

  if (isLoading)
    return (
      <div className="min-h-screen flex flex-col bg-background">
        <Header />
        <main className="flex-1 pt-6 pb-16 px-4 max-w-6xl mx-auto w-full">
          <ListPageSkeleton />
        </main>
      </div>
    );

  return (
    <div className="min-h-screen flex flex-col bg-background">
      <Header />
      <main className="flex-1 pt-6 pb-16 px-4 max-w-6xl mx-auto w-full">
        <div className="flex items-center gap-3 mb-8">
          <div className="p-2.5 rounded-xl bg-primary/10">
            <Gauge className="h-6 w-6 text-primary" />
          </div>
          <div>
            <h1 className="text-2xl font-bold text-foreground">API Rate Limits</h1>
            <p className="text-sm text-muted-foreground">Monitor your API usage and rate limits</p>
          </div>
        </div>

        {error ? (
          <PageErrorState onRetry={refetch} />
        ) : !rateLimits || rateLimits.length === 0 ? (
          <Card>
            <CardContent>
              <EmptyState
                icon={<Gauge className="h-12 w-12" />}
                title="No rate limit data"
                description="API rate limit data will appear here as you use the API."
              />
            </CardContent>
          </Card>
        ) : (
          <>
            {/* Summary Cards */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
              {Object.entries(
                rateLimits.reduce((acc: Record<string, number>, rl) => {
                  acc[rl.action] = (acc[rl.action] || 0) + rl.attempts;
                  return acc;
                }, {})
              )
                .slice(0, 3)
                .map(([action, total]) => {
                  const limit = limitFor(action);
                  const pct = limit ? Math.min(100, ((total as number) / limit) * 100) : null;
                  return (
                    <Card key={action}>
                      <CardContent className="pt-5 pb-5">
                        <div className="flex items-center justify-between mb-2">
                          <span className="text-sm font-medium capitalize">{action.replace(/_/g, " ")}</span>
                          {limit ? (
                            <Badge variant={pct! > 80 ? "destructive" : "secondary"}>
                              {total}/{limit}
                            </Badge>
                          ) : (
                            <Badge variant="secondary">{total} attempts</Badge>
                          )}
                        </div>
                        {limit ? (
                          <Progress value={pct!} className="h-2" />
                        ) : (
                          <p className="text-xs text-muted-foreground">No fixed per-action limit is configured for this action.</p>
                        )}
                      </CardContent>
                    </Card>
                  );
                })}
            </div>

            {/* Detailed Log */}
            <Card>
              <CardHeader>
                <CardTitle className="text-lg">Rate Limit Log</CardTitle>
                <CardDescription>Recent rate limit windows</CardDescription>
              </CardHeader>
              <CardContent className="p-0">
                <div className="divide-y divide-border">
                  {rateLimits.map((rl) => {
                    const limit = limitFor(rl.action);
                    const pct = limit ? (rl.attempts / limit) * 100 : null;
                    return (
                      <div key={rl.id} className="px-6 py-3 flex items-center justify-between">
                        <div className="flex items-center gap-3">
                          {pct !== null && pct > 80 ? (
                            <AlertTriangle className="h-4 w-4 text-destructive" />
                          ) : (
                            <Shield className="h-4 w-4 text-muted-foreground" />
                          )}
                          <div>
                            <p className="text-sm font-medium capitalize">{rl.action.replace(/_/g, " ")}</p>
                            <p className="text-xs text-muted-foreground">
                              {format(new Date(rl.window_start), "MMM d, HH:mm")} · {rl.attempts} attempts{limit ? ` of ${limit}` : ""}
                            </p>
                          </div>
                        </div>
                        {pct !== null && <Progress value={Math.min(100, pct)} className="w-24 h-2" />}
                      </div>
                    );
                  })}
                </div>
              </CardContent>
            </Card>
          </>
        )}

        <p className="text-xs text-muted-foreground mt-6">
          The API-call limit shown is your account's hourly limit from the tier settings. Sign-in and sign-up attempts are throttled by the auth server; actions without a configured limit show attempts only.
        </p>
      </main>
    </div>
  );
};

export default ApiRateLimits;
