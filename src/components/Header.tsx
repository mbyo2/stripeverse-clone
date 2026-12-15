import { useState, useEffect } from "react";
import { Link, useLocation } from "react-router";
import { useTheme } from "next-themes";
import { Button } from "@/components/ui/button";
import GlobalSearch from "@/components/GlobalSearch";
import { useAuth } from "@/contexts/AuthContext";
import { useRoles } from "@/contexts/RoleContext";
import { headerMenuVisibility } from "@/lib/roleVisibility";
import { useProfile } from "@/hooks/useProfile";
import { useFeatureVisibility } from "@/hooks/useFeatureVisibility";
import { RoleSwitcher } from "@/components/RoleSwitcher";
import { RoleBadge } from "@/components/FeatureAccess";
import { CurrencySelector } from "@/components/CurrencySelector";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { Separator } from "@/components/ui/separator";
import { 
  ChevronDown,
  AlertCircle,
  BarChart3, 
  Settings, 
  HelpCircle, 
  Star, 
  Menu,
  Home,
  Wallet,
  ArrowLeftRight,
  CreditCard as CardIcon,
  Users,
  FileText,
  Phone,
  BookOpen,
  DollarSign,
  LogIn,
  UserPlus,
  LogOut,
  User,
  Shield,
  Layers,
  Sun,
  Moon,
  Globe,
  Bell,
  Code2,
  Clock,
  Building2,
  Link2,
  GitBranch,
  Coins,
  FileSpreadsheet,
  RotateCcw,
  Banknote,
  Zap,
  Package,
  ShieldCheck,
  Receipt,
  CalendarClock,
  Lock,
  MapPin,
  Search,
  Store,
  Bitcoin,
  Blocks,
  LayoutDashboard,
  ScanFace,
  Activity,
  ReceiptText,
  Landmark,
  MessageSquare,
  FileSearch,
  Inbox,
  Database
} from "lucide-react";
import { isAuthPending } from "@/lib/sessionHint";
import { SkeletonHeaderBar } from "@/components/ui/skeletons";
import NotificationBell from "@/components/notifications/NotificationBell";
import { LanguageSelector } from "@/components/LanguageSelector";
import { AccountSwitcherList } from "@/components/AccountSwitcher";
import Logo from "@/components/Logo";
import { ScopeBadge } from "@/components/ScopeBadge";

const Header = () => {
  const { user, signOut, isAuthReady, hasStoredSession } = useAuth();
  const { roles } = useRoles();
  // Role visibility (CEO directive 2026-10-25): menu entries that
  // belong to a role the user doesn't hold are not rendered at all —
  // an admin-console destination never appears in a plain user's
  // menus, and a business surface never appears for non-business
  // users. The one model in roleVisibility.ts decides the role-owned
  // entries: the Admin and Superadmin nav categories (CEO order
  // 2026-11-21, patterned on the Business category), Subscription
  // and Fraud Rules in the account menus. Fraud Rules belongs to
  // business holders AND the admin tier its route gate admits, so
  // the super_admin owner (no business role row) sees it too.
  // Presentation only; the routes and the database enforce the real
  // rules underneath.
  const menuVisibility = headerMenuVisibility(roles);
  // Unfinished features (CEO directive 2026-10-30): nav entries for
  // gated features render only when the registry says this viewer
  // may see them — admin tier always, regular users only when live.
  const { canSee: canSeeFeature } = useFeatureVisibility();
  const showAdminLinks = menuVisibility.adminLinks;
  const showAdminCategory = menuVisibility.adminCategory;
  const showSuperadminCategory = menuVisibility.superadminCategory;
  const showFraudRules = menuVisibility.fraudRules;
  // Signed-in identity for the account menus (CEO order 2026-11-21):
  // the email is the auth record's own address — the one this
  // account signs in with — and the display name comes from the
  // profile when the user has saved one (profiles is the source of
  // truth for names; see utils/displayName). Email alone renders
  // when no name is saved.
  const { data: profile } = useProfile();
  const displayName =
    [profile?.first_name, profile?.last_name]
      .map((part) => part?.trim())
      .filter(Boolean)
      .join(" ") || null;
  const location = useLocation();
  const { theme, setTheme, resolvedTheme } = useTheme();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "k") {
        e.preventDefault();
        setSearchOpen(true);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  // Route activity is prefix-aware: a nav item is active on its own
  // route and on nested routes beneath it (e.g. Bitcoin Wallet stays
  // lit on /bitcoin-wallet/self-custody, P2P on its sub-pages).
  const isActive = (path: string) =>
    location.pathname === path || location.pathname.startsWith(`${path}/`);
  const isGroupActive = (paths: string[]) => paths.some((p) => isActive(p));

  const closeMobileMenu = () => setMobileMenuOpen(false);

  // Desktop nav on the classic navy bar (CEO decision, 2026-11-11):
  // links are white; the active item sits in a slightly lighter navy
  // pill (white at low opacity over the navy) with semibold white
  // text — the classic PayPal treatment. Gold is reserved for primary
  // action buttons, never for nav state.
  const navBtnClass = (active: boolean) =>
    active
      ? "text-sm font-semibold h-9 px-2.5 text-white bg-white/15 hover:bg-white/15 hover:text-white"
      : "text-sm font-medium h-9 px-2.5 text-white hover:bg-white/10 hover:text-white";

  const toggleTheme = () => {
    setTheme(theme === 'dark' ? 'light' : 'dark');
  };

  // While a stored session is still resolving, hold the signed-in
  // header twin instead of painting the guest chrome (Log In / Sign
  // Up pills, public nav) the session would flip a few frames later
  // — the visible half of the 2026-10-29 wrong-page flash on public
  // pages that don't redirect (pricing, about, …). Resolved guests
  // and resolved users render the real header exactly as before.
  if (isAuthPending({ user, isAuthReady, hasStoredSession })) {
    return (
      <>
        <div className="fixed top-0 left-0 right-0 z-50">
          <SkeletonHeaderBar variant="authed" />
        </div>
        {/* The twin is fixed, so it needs the same in-flow spacer as
            the real header (below) — without it, page content starts
            underneath the bar while the session resolves (CEO,
            2026-11-11: sections must not hide under the bar). */}
        <div aria-hidden="true" className="h-[72px] shrink-0" />
      </>
    );
  }

  const MobileNavLink = ({ to, icon: Icon, children }: { to: string; icon: React.ElementType; children: React.ReactNode }) => (
    <Link 
      to={to} 
      onClick={closeMobileMenu}
      className={`flex items-center gap-3 px-4 py-3 rounded-lg transition-colors text-sm font-medium ${
        isActive(to) ? 'bg-primary text-primary-foreground' : 'text-foreground hover:bg-muted'
      }`}
    >
      <Icon className="h-4 w-4 shrink-0" />
      <span className="flex-1 min-w-0">{children}</span>
      {/* Scope pill (CEO 2026-12-15): Zambia-only vs Global, from
          the registry route map; neutral routes render nothing. */}
      <ScopeBadge route={to} />
    </Link>
  );

  return (
    <>
    <header className="fixed top-0 left-0 right-0 z-50 bg-navy text-white border-b border-white/10">
      <div className="max-w-[1440px] mx-auto px-4 sm:px-6 h-[72px] flex items-center justify-between gap-2">
        {/* Logo */}
        <div className="flex items-center gap-3 xl:gap-4 min-w-0">
          <Link to="/" aria-label="BMaGlass Pay — home" className="flex items-center shrink-0">
            <Logo variant="white" />
          </Link>

          {/* Logged-out Nav */}
          {!user && (
            <nav className="hidden xl:flex items-center gap-8">
              <Link to="/" className="text-[15px] font-medium text-white hover:underline underline-offset-4">
                Personal
              </Link>
              <Link to="/business" className="text-[15px] font-medium text-white hover:underline underline-offset-4">
                Business
              </Link>
              <Link to="/developers" className="text-[15px] font-medium text-white hover:underline underline-offset-4">
                Developers
              </Link>
              <Link to="/markets" className="text-[15px] font-medium text-white hover:underline underline-offset-4">
                Markets
              </Link>
            </nav>
          )}

          {/* Desktop Nav */}
          {user && (
            <nav className="hidden xl:flex items-center gap-0.5 min-w-0">
              <Link to="/dashboard">
                <Button variant="ghost" size="sm" className={navBtnClass(isActive("/dashboard"))}>
                  Dashboard
                </Button>
              </Link>
              {/* The Bitcoin wallet is the product — first destination after
                  Dashboard, and first in visual weight on the navy bar:
                  pill shape, the orange ₿ icon (iconography only —
                  orange is never a solid surface) and a white tint over
                  the navy while inactive. The ACTIVE state follows the
                  classic navy-bar treatment (CEO, 2026-11-11): the
                  lighter-navy pill + semibold white, like every other
                  nav item — no gold, no action blue on nav state. */}
              <Link to="/bitcoin-wallet">
                <Button
                  variant="ghost"
                  size="sm"
                  className={`h-9 rounded-full px-3.5 text-sm shadow-none gap-1.5 ${
                    isActive("/bitcoin-wallet")
                      ? "bg-white/20 font-semibold text-white hover:bg-white/20 hover:text-white"
                      : "bg-white/10 font-medium text-white hover:bg-white/15 hover:text-white"
                  }`}
                >
                  <Bitcoin className="h-4 w-4 text-bitcoin" /> Bitcoin Wallet
                  <ScopeBadge feature="bitcoinWallet" className="hidden 2xl:inline-flex" />
                </Button>
              </Link>
              <Link to="/p2p">
                <Button variant="ghost" size="sm" className={`${navBtnClass(isActive("/p2p"))} gap-1.5`}>
                  P2P Trading
                  <ScopeBadge feature="p2p" className="hidden 2xl:inline-flex" />
                </Button>
              </Link>
              <Link to="/markets">
                <Button variant="ghost" size="sm" className={`${navBtnClass(isActive("/markets"))} gap-1.5`}>
                  Markets
                  <ScopeBadge feature="markets" className="hidden 2xl:inline-flex" />
                </Button>
              </Link>

              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="sm" className={`${navBtnClass(isGroupActive(["/transfer", "/send-money", "/request-money", "/bank-transfers", "/bulk-payments", "/contacts", "/scheduled-payments", "/qr-payments"]))} gap-1`}>
                    Send & Request <ChevronDown className="h-3 w-3" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="w-64">
                  <DropdownMenuItem asChild>
                    <Link to="/transfer" className="flex items-center gap-2">
                      <ArrowLeftRight className="h-4 w-4" /> Transfer Money
                      <ScopeBadge route="/transfer" className="ml-auto" />
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/send-money" className="flex items-center gap-2">
                      <DollarSign className="h-4 w-4" /> Send Money
                      <ScopeBadge route="/send-money" className="ml-auto" />
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/request-money" className="flex items-center gap-2">
                      <Globe className="h-4 w-4" /> Request Money
                      <ScopeBadge route="/request-money" className="ml-auto" />
                    </Link>
                  </DropdownMenuItem>
                  {canSeeFeature('bankTransfers') && (
                  <DropdownMenuItem asChild>
                    <Link to="/bank-transfers" className="flex items-center gap-2">
                      <Building2 className="h-4 w-4" /> Bank Transfers
                      <ScopeBadge route="/bank-transfers" className="ml-auto" />
                    </Link>
                  </DropdownMenuItem>
                  )}
                  <DropdownMenuItem asChild>
                    <Link to="/bulk-payments" className="flex items-center gap-2">
                      <FileSpreadsheet className="h-4 w-4" /> Bulk Payments
                      <ScopeBadge route="/bulk-payments" className="ml-auto" />
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/contacts" className="flex items-center gap-2">
                      <Users className="h-4 w-4" /> Contacts
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/scheduled-payments" className="flex items-center gap-2">
                      <Clock className="h-4 w-4" /> Scheduled Payments
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/qr-payments" className="flex items-center gap-2">
                      <Globe className="h-4 w-4" /> QR Payments
                      <ScopeBadge route="/qr-payments" className="ml-auto" />
                    </Link>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>

              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="sm" className={`${navBtnClass(isGroupActive(["/bitcoin-wallet", "/wallet", "/multi-currency", "/sub-accounts", "/transactions", "/card/new", "/spending-insights", "/refunds", "/card-vault", "/pay-later", "/savings", "/statements", "/transaction-search"]))} gap-1`}>
                    Wallet <ChevronDown className="h-3 w-3" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="w-64">
                  <DropdownMenuItem asChild>
                    <Link to="/bitcoin-wallet" className="flex items-center gap-2">
                      <Bitcoin className="h-4 w-4 text-bitcoin" /> Bitcoin Wallet
                      <ScopeBadge route="/bitcoin-wallet" className="ml-auto" />
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem asChild>
                    <Link to="/wallet" className="flex items-center gap-2">
                      <Wallet className="h-4 w-4" /> My Wallet
                      <ScopeBadge route="/wallet" className="ml-auto" />
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/multi-currency" className="flex items-center gap-2">
                      <Coins className="h-4 w-4" /> Multi-Currency
                      <ScopeBadge route="/multi-currency" className="ml-auto" />
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/sub-accounts" className="flex items-center gap-2">
                      <Layers className="h-4 w-4" /> Sub-accounts
                      <ScopeBadge route="/sub-accounts" className="ml-auto" />
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/transactions" className="flex items-center gap-2">
                      <FileText className="h-4 w-4" /> Transactions
                    </Link>
                  </DropdownMenuItem>
                  {canSeeFeature('virtualCards') && (
                  <DropdownMenuItem asChild>
                    <Link to="/card/new" className="flex items-center gap-2">
                      <CardIcon className="h-4 w-4" /> Virtual Cards
                      <ScopeBadge route="/card/new" className="ml-auto" />
                    </Link>
                  </DropdownMenuItem>
                  )}
                  <DropdownMenuItem asChild>
                    <Link to="/spending-insights" className="flex items-center gap-2">
                      <BarChart3 className="h-4 w-4" /> Spending Insights
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/refunds" className="flex items-center gap-2">
                      <RotateCcw className="h-4 w-4" /> Refunds
                    </Link>
                  </DropdownMenuItem>
                  {canSeeFeature('cardVault') && (
                  <DropdownMenuItem asChild>
                    <Link to="/card-vault" className="flex items-center gap-2">
                      <ShieldCheck className="h-4 w-4" /> Card Vault
                    </Link>
                  </DropdownMenuItem>
                  )}
                  {canSeeFeature('payLater') && (
                  <DropdownMenuItem asChild>
                    <Link to="/pay-later" className="flex items-center gap-2">
                      <Layers className="h-4 w-4" /> Buy Now Pay Later
                    </Link>
                  </DropdownMenuItem>
                  )}
                  <DropdownMenuItem asChild>
                    <Link to="/savings" className="flex items-center gap-2">
                      <Star className="h-4 w-4" /> Savings
                      <ScopeBadge route="/savings" className="ml-auto" />
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/statements" className="flex items-center gap-2">
                      <FileText className="h-4 w-4" /> Statements
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/transaction-search" className="flex items-center gap-2">
                      <Globe className="h-4 w-4" /> Search Transactions
                    </Link>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>

              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="sm" className={`${navBtnClass(isGroupActive(["/business", "/collect-payments", "/payment-links", "/pos", "/split-payments", "/invoices", "/analytics", "/settlements", "/disputes", "/webhook-logs", "/api", "/billing", "/payment-plans", "/escrow", "/bill-payments", "/agent-network", "/fraud-rules", "/ip-whitelist", "/checkout-widget", "/developers"]))} gap-1`}>
                    Business <ChevronDown className="h-3 w-3" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="w-64">
                  <DropdownMenuItem asChild>
                    <Link to="/business" className="flex items-center gap-2">
                      <Users className="h-4 w-4" /> Business Tools
                    </Link>
                  </DropdownMenuItem>
                  {canSeeFeature('collectPayments') && (
                  <DropdownMenuItem asChild>
                    <Link to="/collect-payments" className="flex items-center gap-2">
                      <Banknote className="h-4 w-4" /> Collect Payments
                      <ScopeBadge route="/collect-payments" className="ml-auto" />
                    </Link>
                  </DropdownMenuItem>
                  )}
                  <DropdownMenuItem asChild>
                    <Link to="/payment-links" className="flex items-center gap-2">
                      <Link2 className="h-4 w-4" /> Payment Links
                      <ScopeBadge route="/payment-links" className="ml-auto" />
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/pos" className="flex items-center gap-2">
                      <Store className="h-4 w-4" /> Bitcoin POS
                      <ScopeBadge route="/pos" className="ml-auto" />
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/split-payments" className="flex items-center gap-2">
                      <GitBranch className="h-4 w-4" /> Split Payments
                      <ScopeBadge route="/split-payments" className="ml-auto" />
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/invoices" className="flex items-center gap-2">
                      <FileText className="h-4 w-4" /> Invoices
                      <ScopeBadge route="/invoices" className="ml-auto" />
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/analytics" className="flex items-center gap-2">
                      <BarChart3 className="h-4 w-4" /> Analytics
                    </Link>
                  </DropdownMenuItem>
                  {canSeeFeature('settlements') && (
                  <DropdownMenuItem asChild>
                    <Link to="/settlements" className="flex items-center gap-2">
                      <Receipt className="h-4 w-4" /> Settlements
                    </Link>
                  </DropdownMenuItem>
                  )}
                  <DropdownMenuItem asChild>
                    <Link to="/disputes" className="flex items-center gap-2">
                      <AlertCircle className="h-4 w-4" /> Disputes
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/webhook-logs" className="flex items-center gap-2">
                      <Zap className="h-4 w-4" /> Webhook Logs
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/api" className="flex items-center gap-2">
                      <Code2 className="h-4 w-4" /> API Management
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/billing" className="flex items-center gap-2">
                      <DollarSign className="h-4 w-4" /> Billing
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/payment-plans" className="flex items-center gap-2">
                      <CalendarClock className="h-4 w-4" /> Payment Plans
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/escrow" className="flex items-center gap-2">
                      <Lock className="h-4 w-4" /> Escrow
                      <ScopeBadge route="/escrow" className="ml-auto" />
                    </Link>
                  </DropdownMenuItem>
                  {canSeeFeature('billPayments') && (
                  <DropdownMenuItem asChild>
                    <Link to="/bill-payments" className="flex items-center gap-2">
                      <Zap className="h-4 w-4" /> Bill Payments
                      <ScopeBadge route="/bill-payments" className="ml-auto" />
                    </Link>
                  </DropdownMenuItem>
                  )}
                  {canSeeFeature('agentNetwork') && (
                  <DropdownMenuItem asChild>
                    <Link to="/agent-network" className="flex items-center gap-2">
                      <Globe className="h-4 w-4" /> Agent Network
                      <ScopeBadge route="/agent-network" className="ml-auto" />
                    </Link>
                  </DropdownMenuItem>
                  )}
                  {showFraudRules && (
                  <DropdownMenuItem asChild>
                    <Link to="/fraud-rules" className="flex items-center gap-2">
                      <Shield className="h-4 w-4" /> Fraud Rules
                    </Link>
                  </DropdownMenuItem>
                  )}
                  <DropdownMenuItem asChild>
                    <Link to="/ip-whitelist" className="flex items-center gap-2">
                      <ShieldCheck className="h-4 w-4" /> IP Whitelist
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/checkout-widget" className="flex items-center gap-2">
                      <Code2 className="h-4 w-4" /> Checkout Widget
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/developers" className="flex items-center gap-2">
                      <Code2 className="h-4 w-4" /> Developers
                      <ScopeBadge route="/developers" className="ml-auto" />
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/developers/connectors" className="flex items-center gap-2">
                      <Blocks className="h-4 w-4" /> Connectors &amp; SDKs
                      <ScopeBadge route="/developers/connectors" className="ml-auto" />
                    </Link>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>

              {/* Admin + Superadmin categories (CEO order 2026-11-21):
                  the console gets its own top-level categories,
                  patterned exactly on Business above — same dropdown
                  primitives, same trigger treatment. Admin carries
                  the day-to-day operations surfaces (admin tier);
                  Superadmin carries governance (super_admin ONLY —
                  absent, not disabled, for plain admins). Every
                  route keeps its own gate underneath; these menus
                  are presentation, decided by the one model in
                  roleVisibility.ts. */}
              {showAdminCategory && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="sm" className={`${navBtnClass(isGroupActive(["/admin-dashboard", "/admin/users", "/admin/identity", "/admin/p2p", "/admin/transactions", "/admin/merchants", "/admin/refunds", "/admin/bank-payouts", "/admin/paypal", "/aml-screening", "/compliance", "/feedback-dashboard", "/audit-logs"]))} gap-1`}>
                    Admin <ChevronDown className="h-3 w-3" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="w-52">
                  <DropdownMenuItem asChild>
                    <Link to="/admin-dashboard" className="flex items-center gap-2">
                      <LayoutDashboard className="h-4 w-4" /> Admin Dashboard
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/admin/users" className="flex items-center gap-2">
                      <Users className="h-4 w-4" /> User Directory
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/admin/identity" className="flex items-center gap-2">
                      <ScanFace className="h-4 w-4" /> Identity Review
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/admin/p2p" className="flex items-center gap-2">
                      <ArrowLeftRight className="h-4 w-4" /> P2P Console
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/admin/transactions" className="flex items-center gap-2">
                      <Activity className="h-4 w-4" /> Transactions
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/admin/merchants" className="flex items-center gap-2">
                      <Store className="h-4 w-4" /> Merchants
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/admin/refunds" className="flex items-center gap-2">
                      <ReceiptText className="h-4 w-4" /> Refunds
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/admin/bank-payouts" className="flex items-center gap-2">
                      <Building2 className="h-4 w-4" /> Bank Payouts
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/admin/paypal" className="flex items-center gap-2">
                      <Landmark className="h-4 w-4" /> PayPal
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/aml-screening" className="flex items-center gap-2">
                      <ShieldCheck className="h-4 w-4" /> AML Screening
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/compliance" className="flex items-center gap-2">
                      <Shield className="h-4 w-4" /> Compliance
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/feedback-dashboard" className="flex items-center gap-2">
                      <MessageSquare className="h-4 w-4" /> Feedback
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/audit-logs" className="flex items-center gap-2">
                      <FileText className="h-4 w-4" /> Audit Logs
                    </Link>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              )}

              {showSuperadminCategory && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="sm" className={`${navBtnClass(isGroupActive(["/admin/settings", "/admin/treasury", "/admin/forensics", "/admin/role-requests", "/admin/receiving-accounts", "/admin/mastercard-move", "/admin/moonpay", "/backup-export"]))} gap-1`}>
                    Superadmin <ChevronDown className="h-3 w-3" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="w-52">
                  <DropdownMenuItem asChild>
                    <Link to="/admin/settings" className="flex items-center gap-2">
                      <Settings className="h-4 w-4" /> Platform Settings
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/admin/treasury" className="flex items-center gap-2">
                      <Landmark className="h-4 w-4" /> Treasury &amp; Reports
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/admin/forensics" className="flex items-center gap-2">
                      <FileSearch className="h-4 w-4" /> Forensic Audit
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/admin/role-requests" className="flex items-center gap-2">
                      <Inbox className="h-4 w-4" /> Role Requests
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/admin/receiving-accounts" className="flex items-center gap-2">
                      <Database className="h-4 w-4" /> Receiving Accounts
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/admin/mastercard-move" className="flex items-center gap-2">
                      <Globe className="h-4 w-4" /> Cross-Border Payouts
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/admin/moonpay" className="flex items-center gap-2">
                      <CardIcon className="h-4 w-4" /> MoonPay
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/backup-export" className="flex items-center gap-2">
                      <Package className="h-4 w-4" /> Backup &amp; Export
                    </Link>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              )}
            </nav>
          )}
        </div>

        {/* Right Side */}
        <div className="hidden xl:flex items-center gap-2 shrink-0">
          {user ? (
            <>
              {/* Width budget: the bar's container is 1440px (1392px
                  of content) since 2026-11-21 — widened from 1200px
                  when the Admin + Superadmin categories joined the
                  nav (a super_admin's eight-item nav measures ~924px
                  and could not share the old 1152px content width
                  with the logo and this cluster: the last triggers
                  painted over the cluster and ate its clicks, the
                  2026-11-11 defect class). Nav paddings and gaps were
                  tightened a notch at the same time, and below 2xl
                  the search icon yields its 36px for admin-tier
                  viewers (the ⌘K shortcut — this pill's own hint —
                  still opens search for them; at 2xl the pill shows
                  for everyone). Page content keeps its own 1200px
                  column; only the bar breathes wider. The account
                  switcher, language/currency selectors and role badge
                  live in the avatar menu (below) for the same reason. */}
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setSearchOpen(true)}
                className="hidden 2xl:flex h-9 gap-2 font-normal w-28 justify-start rounded-full border border-white/30 text-white/80 hover:bg-white/10 hover:text-white"
              >
                <Search className="h-3.5 w-3.5" />
                <span className="text-xs">Search...</span>
                <kbd className="ml-auto text-[10px] bg-white/15 px-1.5 py-0.5 rounded">⌘K</kbd>
              </Button>
              {!showAdminCategory && (
              <Button
                variant="ghost"
                size="icon"
                onClick={() => setSearchOpen(true)}
                className="h-9 w-9 2xl:hidden text-white hover:bg-white/10 hover:text-white"
                aria-label="Search"
              >
                <Search className="h-4 w-4" />
              </Button>
              )}
              <NotificationBell />

              <Button
                variant="ghost"
                size="icon"
                onClick={toggleTheme}
                className="h-9 w-9 text-white hover:bg-white/10 hover:text-white"
                aria-label="Toggle theme"
              >
                {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
              </Button>

              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="sm" className="h-9 gap-1 px-2 text-white hover:bg-white/10 hover:text-white">
                    <div className="w-6 h-6 rounded-full bg-white/15 flex items-center justify-center">
                      <User className="h-3.5 w-3.5 text-white" />
                    </div>
                    <ChevronDown className="h-3 w-3" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-72">
                  {/* Signed-in identity (CEO order 2026-11-21): whose
                      account this is, at the top of the account menu —
                      the saved name when there is one, and always the
                      account's own email address from the auth record,
                      so the signed-in account is never a guess. */}
                  <div className="px-2 pt-2 pb-1">
                    {displayName && (
                      <p className="text-sm font-semibold leading-tight truncate">{displayName}</p>
                    )}
                    <p className="text-xs text-muted-foreground leading-tight truncate">{user.email}</p>
                  </div>
                  <DropdownMenuSeparator />
                  {/* Account hub: switcher, role and display preferences moved
                      here from the header row (see width budget above). */}
                  <div className="px-2 pt-1.5 pb-1">
                    <RoleBadge />
                  </div>
                  <AccountSwitcherList />
                  <div className="px-2 py-1 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs text-muted-foreground">Language</span>
                      <LanguageSelector compact />
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs text-muted-foreground">Currency</span>
                      <CurrencySelector compact />
                    </div>
                  </div>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem asChild>
                    <Link to="/settings" className="flex items-center gap-2">
                      <Settings className="h-4 w-4" /> Settings
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/security-settings" className="flex items-center gap-2">
                      <Shield className="h-4 w-4" /> Security
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/rewards" className="flex items-center gap-2">
                      <Star className="h-4 w-4" /> Rewards
                    </Link>
                  </DropdownMenuItem>
                  {showAdminLinks && (
                  <DropdownMenuItem asChild>
                    <Link to="/tier-management" className="flex items-center gap-2">
                      <Layers className="h-4 w-4" /> Subscription
                    </Link>
                  </DropdownMenuItem>
                  )}
                  <DropdownMenuItem asChild>
                    <Link to="/role-management" className="flex items-center gap-2">
                      <Users className="h-4 w-4" /> Role Management
                    </Link>
                  </DropdownMenuItem>
                  {/* Audit Logs and Backup & Export used to sit here as
                      scattered one-off entries; they now live in the
                      Admin and Superadmin nav categories respectively
                      (CEO order 2026-11-21), one home per surface. */}
                  {showFraudRules && (
                  <DropdownMenuItem asChild>
                    <Link to="/fraud-rules" className="flex items-center gap-2">
                      <Shield className="h-4 w-4" /> Fraud Rules
                    </Link>
                  </DropdownMenuItem>
                  )}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem asChild>
                    <Link to="/support" className="flex items-center gap-2">
                      <HelpCircle className="h-4 w-4" /> Help & Support
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={signOut} className="text-destructive">
                    <LogOut className="h-4 w-4 mr-2" /> Sign Out
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </>
          ) : (
            <div className="flex items-center gap-3">
              <Link to="/support" className="hidden xl:block text-[15px] font-medium text-white hover:underline underline-offset-4 mr-1">
                Help
              </Link>
              <Button variant="ghost" size="icon" onClick={toggleTheme} className="h-10 w-10 rounded-full text-white hover:bg-white/10 hover:text-white" aria-label="Toggle theme">
                {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
              </Button>
              <Link to="/login">
                <Button variant="ghost" className="h-12 rounded-full bg-secondary px-7 text-[15px] font-semibold text-secondary-foreground shadow-none hover:bg-secondary/80 hover:text-secondary-foreground">
                  Log In
                </Button>
              </Link>
              <Link to="/register">
                <Button className="h-12 rounded-full bg-gold px-7 text-[15px] font-semibold text-gold-foreground shadow-none hover:bg-gold-hover">
                  Sign Up
                </Button>
              </Link>
            </div>
          )}
        </div>

        {/* Mobile Menu */}
        <div className="xl:hidden flex items-center gap-2 shrink-0">
          {user && <NotificationBell />}
          <Sheet open={mobileMenuOpen} onOpenChange={setMobileMenuOpen}>
            <SheetTrigger asChild>
              <Button variant="ghost" size="icon" className="h-9 w-9 text-white hover:bg-white/10 hover:text-white" aria-label="Open menu">
                <Menu className="h-5 w-5" />
              </Button>
            </SheetTrigger>
            <SheetContent side="right" className="w-[85vw] max-w-80 p-0 gap-0 flex flex-col overflow-hidden">
              <SheetHeader className="px-6 pt-6 pb-2 shrink-0">
                <SheetTitle className="text-left pr-8">
                  <Logo variant={resolvedTheme === "dark" ? "white" : "color"} />
                </SheetTitle>
              </SheetHeader>

              <div className="flex-1 min-h-0 overflow-y-auto px-6 pb-6">
              <div className="mt-2 space-y-1">
                {user ? (
                  <>
                    <div className="px-4 py-3 mb-2">
                      <RoleBadge />
                      {/* Signed-in identity (CEO order 2026-11-21): the
                          account's own email, with the saved name when
                          there is one — same block as the desktop
                          account menu. */}
                      <div className="mt-2">
                        {displayName && (
                          <p className="text-sm font-semibold leading-tight truncate">{displayName}</p>
                        )}
                        <p className="text-xs text-muted-foreground leading-tight truncate">{user.email}</p>
                      </div>
                    </div>

                    <AccountSwitcherList onNavigate={closeMobileMenu} />

                    <Separator className="my-2" />
                    <MobileNavLink to="/dashboard" icon={Home}>Dashboard</MobileNavLink>
                    {/* The main product, first in the drawer: pale orange
                        tint + orange ₿ while inactive; the active state is
                        the standard primary blue (one-blue rule, CEO
                        2026-11-11) — orange is never a solid active surface. */}
                    <Link
                      to="/bitcoin-wallet"
                      onClick={closeMobileMenu}
                      className={`flex items-center gap-3 px-4 py-3 rounded-lg transition-colors text-sm font-semibold ${
                        isActive("/bitcoin-wallet")
                          ? "bg-primary text-primary-foreground"
                          : "bg-bitcoin/15 text-foreground hover:bg-bitcoin/25"
                      }`}
                    >
                      <Bitcoin className={`h-4 w-4 ${isActive("/bitcoin-wallet") ? "text-primary-foreground" : "text-bitcoin"}`} />
                      <span className="flex-1">Bitcoin Wallet</span>
                      <ScopeBadge feature="bitcoinWallet" />
                    </Link>
                    <MobileNavLink to="/p2p" icon={ArrowLeftRight}>P2P Trading</MobileNavLink>
                    <MobileNavLink to="/markets" icon={BarChart3}>Markets</MobileNavLink>
                    
                    <Separator className="my-2" />
                    <p className="px-4 py-2 text-xs font-semibold text-muted-foreground uppercase tracking-wider">Money</p>
                    <MobileNavLink to="/wallet" icon={Wallet}>Wallet</MobileNavLink>
                    <MobileNavLink to="/multi-currency" icon={Coins}>Multi-Currency</MobileNavLink>
                    <MobileNavLink to="/sub-accounts" icon={Layers}>Sub-accounts</MobileNavLink>
                    <MobileNavLink to="/transactions" icon={FileText}>Transactions</MobileNavLink>
                    <MobileNavLink to="/transfer" icon={ArrowLeftRight}>Transfer</MobileNavLink>
                    <MobileNavLink to="/send-money" icon={DollarSign}>Send Money</MobileNavLink>
                    <MobileNavLink to="/request-money" icon={Globe}>Request Money</MobileNavLink>
                    {canSeeFeature('bankTransfers') && <MobileNavLink to="/bank-transfers" icon={Building2}>Bank Transfers</MobileNavLink>}
                    <MobileNavLink to="/bulk-payments" icon={FileSpreadsheet}>Bulk Payments</MobileNavLink>
                    <MobileNavLink to="/contacts" icon={Users}>Contacts</MobileNavLink>
                    {canSeeFeature('virtualCards') && <MobileNavLink to="/card/new" icon={CardIcon}>Virtual Cards</MobileNavLink>}
                    <MobileNavLink to="/spending-insights" icon={BarChart3}>Spending Insights</MobileNavLink>
                    <MobileNavLink to="/refunds" icon={RotateCcw}>Refunds</MobileNavLink>
                    {canSeeFeature('cardVault') && <MobileNavLink to="/card-vault" icon={ShieldCheck}>Card Vault</MobileNavLink>}
                    {canSeeFeature('payLater') && <MobileNavLink to="/pay-later" icon={Layers}>Buy Now Pay Later</MobileNavLink>}
                    <MobileNavLink to="/scheduled-payments" icon={Clock}>Scheduled Payments</MobileNavLink>
                    <MobileNavLink to="/qr-payments" icon={Globe}>QR Payments</MobileNavLink>
                    <MobileNavLink to="/savings" icon={Star}>Savings</MobileNavLink>
                    <MobileNavLink to="/statements" icon={FileText}>Statements</MobileNavLink>
                    <MobileNavLink to="/transaction-search" icon={Globe}>Search Transactions</MobileNavLink>
                    
                    <Separator className="my-2" />
                    <p className="px-4 py-2 text-xs font-semibold text-muted-foreground uppercase tracking-wider">Business</p>
                    <MobileNavLink to="/business" icon={Users}>Business Tools</MobileNavLink>
                    {canSeeFeature('collectPayments') && <MobileNavLink to="/collect-payments" icon={Banknote}>Collect Payments</MobileNavLink>}
                    <MobileNavLink to="/payment-links" icon={Link2}>Payment Links</MobileNavLink>
                    <MobileNavLink to="/pos" icon={Store}>Bitcoin POS</MobileNavLink>
                    <MobileNavLink to="/split-payments" icon={GitBranch}>Split Payments</MobileNavLink>
                    <MobileNavLink to="/invoices" icon={FileText}>Invoices</MobileNavLink>
                    {canSeeFeature('settlements') && <MobileNavLink to="/settlements" icon={Receipt}>Settlements</MobileNavLink>}
                    <MobileNavLink to="/disputes" icon={AlertCircle}>Disputes</MobileNavLink>
                    <MobileNavLink to="/webhook-logs" icon={Zap}>Webhook Logs</MobileNavLink>
                    <MobileNavLink to="/analytics" icon={BarChart3}>Analytics</MobileNavLink>
                    <MobileNavLink to="/api" icon={Code2}>API</MobileNavLink>
                    <MobileNavLink to="/sdk-docs" icon={Package}>SDK Docs</MobileNavLink>
                    <MobileNavLink to="/billing" icon={DollarSign}>Billing</MobileNavLink>
                    <MobileNavLink to="/payment-plans" icon={CalendarClock}>Payment Plans</MobileNavLink>
                    <MobileNavLink to="/escrow" icon={Lock}>Escrow</MobileNavLink>
                    {canSeeFeature('billPayments') && <MobileNavLink to="/bill-payments" icon={Zap}>Bill Payments</MobileNavLink>}
                    {canSeeFeature('agentNetwork') && <MobileNavLink to="/agent-network" icon={MapPin}>Agent Network</MobileNavLink>}
                    {showFraudRules && <MobileNavLink to="/fraud-rules" icon={Shield}>Fraud Rules</MobileNavLink>}
                    <MobileNavLink to="/ip-whitelist" icon={ShieldCheck}>IP Whitelist</MobileNavLink>
                    <MobileNavLink to="/checkout-widget" icon={Code2}>Checkout Widget</MobileNavLink>
                    <MobileNavLink to="/developers" icon={Code2}>Developers</MobileNavLink>

                    {/* Admin + Superadmin drawer sections (CEO order
                        2026-11-21): the same two categories as the
                        desktop nav, in the drawer's labelled-section
                        pattern. Superadmin is super_admin only —
                        absent for plain admins, like the desktop. */}
                    {showAdminCategory && (
                    <>
                    <Separator className="my-2" />
                    <p className="px-4 py-2 text-xs font-semibold text-muted-foreground uppercase tracking-wider">Admin</p>
                    <MobileNavLink to="/admin-dashboard" icon={LayoutDashboard}>Admin Dashboard</MobileNavLink>
                    <MobileNavLink to="/admin/users" icon={Users}>User Directory</MobileNavLink>
                    <MobileNavLink to="/admin/identity" icon={ScanFace}>Identity Review</MobileNavLink>
                    <MobileNavLink to="/admin/p2p" icon={ArrowLeftRight}>P2P Console</MobileNavLink>
                    <MobileNavLink to="/admin/transactions" icon={Activity}>Transactions</MobileNavLink>
                    <MobileNavLink to="/admin/merchants" icon={Store}>Merchants</MobileNavLink>
                    <MobileNavLink to="/admin/refunds" icon={ReceiptText}>Refunds</MobileNavLink>
                    <MobileNavLink to="/admin/bank-payouts" icon={Building2}>Bank Payouts</MobileNavLink>
                    <MobileNavLink to="/admin/paypal" icon={Landmark}>PayPal</MobileNavLink>
                    <MobileNavLink to="/aml-screening" icon={ShieldCheck}>AML Screening</MobileNavLink>
                    <MobileNavLink to="/compliance" icon={Shield}>Compliance</MobileNavLink>
                    <MobileNavLink to="/feedback-dashboard" icon={MessageSquare}>Feedback</MobileNavLink>
                    <MobileNavLink to="/audit-logs" icon={FileText}>Audit Logs</MobileNavLink>
                    </>
                    )}

                    {showSuperadminCategory && (
                    <>
                    <Separator className="my-2" />
                    <p className="px-4 py-2 text-xs font-semibold text-muted-foreground uppercase tracking-wider">Superadmin</p>
                    <MobileNavLink to="/admin/settings" icon={Settings}>Platform Settings</MobileNavLink>
                    <MobileNavLink to="/admin/treasury" icon={Landmark}>Treasury & Reports</MobileNavLink>
                    <MobileNavLink to="/admin/forensics" icon={FileSearch}>Forensic Audit</MobileNavLink>
                    <MobileNavLink to="/admin/role-requests" icon={Inbox}>Role Requests</MobileNavLink>
                    <MobileNavLink to="/admin/receiving-accounts" icon={Database}>Receiving Accounts</MobileNavLink>
                    <MobileNavLink to="/admin/mastercard-move" icon={Globe}>Cross-Border Payouts</MobileNavLink>
                    <MobileNavLink to="/admin/moonpay" icon={CardIcon}>MoonPay</MobileNavLink>
                    <MobileNavLink to="/backup-export" icon={Package}>Backup & Export</MobileNavLink>
                    </>
                    )}

                    <Separator className="my-2" />
                    <p className="px-4 py-2 text-xs font-semibold text-muted-foreground uppercase tracking-wider">Account</p>
                    <MobileNavLink to="/rewards" icon={Star}>Rewards</MobileNavLink>
                    {showAdminLinks && <MobileNavLink to="/tier-management" icon={Layers}>Tier Limits</MobileNavLink>}
                    <MobileNavLink to="/role-management" icon={Users}>Role Management</MobileNavLink>
                    <MobileNavLink to="/settings" icon={Settings}>Settings</MobileNavLink>
                    <MobileNavLink to="/security-settings" icon={Shield}>Security</MobileNavLink>
                    {/* Audit Logs + Backup & Export moved to the Admin /
                        Superadmin sections above (CEO order 2026-11-21). */}
                    {showFraudRules && <MobileNavLink to="/fraud-rules" icon={Shield}>Fraud Rules</MobileNavLink>}
                    
                    <Separator className="my-2" />
                    <p className="px-4 py-2 text-xs font-semibold text-muted-foreground uppercase tracking-wider">Preferences</p>
                    <div className="px-4 py-2">
                      <CurrencySelector />
                    </div>
                    <div className="px-4 py-2">
                      <LanguageSelector />
                    </div>

                    <button 
                      onClick={toggleTheme}
                      className="flex items-center gap-3 px-4 py-3 rounded-lg w-full text-left hover:bg-muted transition-colors text-sm font-medium"
                    >
                      {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
                      <span>{theme === 'dark' ? 'Light Mode' : 'Dark Mode'}</span>
                    </button>

                    <Separator className="my-2" />
                    <MobileNavLink to="/support" icon={HelpCircle}>Help & Support</MobileNavLink>
                    <MobileNavLink to="/faq" icon={BookOpen}>FAQ</MobileNavLink>
                  </>
                ) : (
                  <>
                    <MobileNavLink to="/" icon={Home}>Home</MobileNavLink>
                    <MobileNavLink to="/bitcoin-wallet" icon={Bitcoin}>Bitcoin Wallet</MobileNavLink>
                    <MobileNavLink to="/markets" icon={BarChart3}>Markets</MobileNavLink>
                    <MobileNavLink to="/about" icon={Users}>About</MobileNavLink>
                    <MobileNavLink to="/pricing" icon={DollarSign}>Pricing</MobileNavLink>
                    <MobileNavLink to="/developers" icon={Code2}>Developers</MobileNavLink>
                    <MobileNavLink to="/faq" icon={HelpCircle}>FAQ</MobileNavLink>
                    <MobileNavLink to="/contact" icon={Phone}>Contact</MobileNavLink>
                    
                    <Separator className="my-4" />
                    <button 
                      onClick={toggleTheme}
                      className="flex items-center gap-3 px-4 py-3 rounded-lg w-full text-left hover:bg-muted transition-colors text-sm font-medium"
                    >
                      {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
                      <span>{theme === 'dark' ? 'Light Mode' : 'Dark Mode'}</span>
                    </button>
                  </>
                )}
              </div>
              </div>

              {/* Pinned footer — Sign Out (or Log In / Sign Up) is always
                  visible at the bottom of the drawer, no scrolling needed. */}
              <div className="shrink-0 border-t border-border bg-background px-6 py-4">
                {user ? (
                  <button
                    onClick={() => { signOut(); closeMobileMenu(); }}
                    className="flex items-center justify-center gap-2 w-full h-12 rounded-full bg-destructive/10 text-destructive hover:bg-destructive/15 transition-colors text-[15px] font-semibold"
                  >
                    <LogOut className="h-4 w-4" />
                    <span>Sign Out</span>
                  </button>
                ) : (
                  <div className="space-y-3">
                    <Link to="/login" onClick={closeMobileMenu}>
                      <Button variant="ghost" className="w-full gap-2 rounded-full h-12 bg-secondary text-[15px] font-semibold text-secondary-foreground shadow-none hover:bg-secondary/80 hover:text-secondary-foreground">
                        <LogIn className="h-4 w-4" /> Log In
                      </Button>
                    </Link>
                    <Link to="/register" onClick={closeMobileMenu}>
                      <Button className="w-full gap-2 rounded-full h-12 bg-gold text-[15px] font-semibold text-gold-foreground shadow-none hover:bg-gold-hover">
                        <UserPlus className="h-4 w-4" /> Sign Up
                      </Button>
                    </Link>
                  </div>
                )}
              </div>
            </SheetContent>
          </Sheet>
        </div>
      </div>
    </header>
    {/* The header is fixed, so it contributes no layout height. This in-flow
        spacer reserves exactly the header's height (72px) at the top of
        every page that renders <Header />, so page content — back buttons,
        titles, everything — starts below the header at rest and scrolls
        under it. This is the ONLY header offset in the app: pages must not
        add their own pt- compensation for the header. */}
    <div aria-hidden="true" className="h-[72px] shrink-0" />
    <GlobalSearch open={searchOpen} onOpenChange={setSearchOpen} />
    </>
  );
};

export default Header;
