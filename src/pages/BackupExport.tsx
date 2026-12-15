import Header from "@/components/Header";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Database } from "lucide-react";

// Anti-fake audit 2026-12-15: this page previously presented
// simulated backups (mock backup list, invented encryption/retention
// stats, a restore that restored nothing) as real. No backup
// storage is connected, so the page says so plainly and offers no
// button that pretends otherwise. The data-backup edge function
// refuses the same way server-side.
const BackupExport = () => {
  return (
    <div className="min-h-screen flex flex-col bg-background">
      <Header />
      <main className="flex-1 pt-6 pb-16 px-4 max-w-4xl mx-auto w-full">
        <div className="flex items-center gap-3 mb-8">
          <div className="p-2.5 rounded-xl bg-primary/10">
            <Database className="h-6 w-6 text-primary" />
          </div>
          <div>
            <h1 className="text-2xl font-bold text-foreground">Backup &amp; Export</h1>
            <p className="text-sm text-muted-foreground">Platform backups</p>
          </div>
        </div>

        <Card>
          <CardHeader>
            <CardTitle className="text-lg">Backups are not connected yet</CardTitle>
            <CardDescription>
              No backup storage is connected to BMaGlass Pay, so this page cannot create,
              list, restore or schedule a backup — and it will not pretend to. Nothing
              shown here before was a real backup.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-sm text-muted-foreground">
            <p>
              Until backup storage is connected and a restore has been proven end to end,
              database backups are managed by the platform operator in the Supabase
              dashboard. Do not rely on this page for disaster recovery.
            </p>
            <p>
              For your own records, your transaction history and statements remain available
              in the app under Transactions and Statements.
            </p>
          </CardContent>
        </Card>
      </main>
    </div>
  );
};

export default BackupExport;
