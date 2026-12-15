// /admin/float — platform float by rail. Admin reads, super_admin
// records (role split). Separate from the super-only Treasury page
// so admins keep read visibility of low/unfunded rails.
import Header from "@/components/Header";
import FloatPanel from "@/components/admin/FloatPanel";

const AdminFloat = () => (
  <div className="min-h-screen flex flex-col bg-background">
    <Header />
    <main className="flex-1 pt-6 pb-16 px-4 sm:px-6 max-w-[1200px] mx-auto w-full">
      <div className="mb-6">
        <h1 className="text-3xl font-bold mb-2">Platform Float</h1>
        <p className="text-muted-foreground">
          The money backing each rail — Lenco, Bitcoin, USDT per chain, bill aggregator and
          PayPal. Unfunded rails are unavailable and their gates refuse honestly; nothing here
          invents float.
        </p>
      </div>
      <FloatPanel />
    </main>
  </div>
);

export default AdminFloat;
