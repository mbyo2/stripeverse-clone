import { toUserFacingError } from "@/utils/userFacingError";
import { ScopeBadge } from "@/components/ScopeBadge";

import React, { useState, useEffect } from 'react';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import Header from "@/components/Header";
import { SettingsSkeleton } from "@/components/ui/skeletons";
import { User, Shield, Bell, CreditCard, LogOut, Camera, Loader2, ChevronRight, Settings as SettingsIcon, Sun, Moon, Monitor, Palette, Lock, CheckCircle2, XCircle } from "lucide-react";
import { useAuth } from "@/contexts/AuthContext";
import { useTheme } from "next-themes";
import { useToast } from "@/hooks/use-toast";
import { useFeatureVisibility } from "@/hooks/useFeatureVisibility";
import { useNavigate, Link } from "react-router";
import { CurrencySelector } from "@/components/CurrencySelector";
import { supabase } from "@/integrations/supabase/client";
import { recordSecurityEvent } from "@/lib/securityEvents";
import { useQueryClient } from "@tanstack/react-query";
import { usePlatformSettings } from "@/hooks/useSubaccounts";
import { computePaymentLinkBreakdown, type FeePayer } from "@/utils/splitPayments";
import { resolveSignedUrl } from "@/utils/storageUrls";

const Settings = () => {
  const { user, signOut } = useAuth();
  const { canSee } = useFeatureVisibility();
  const { theme, setTheme } = useTheme();
  const { toast } = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [isLoading, setIsLoading] = useState(false);
  const [profileLoading, setProfileLoading] = useState(true);
  const [activeSection, setActiveSection] = useState('profile');

  const [profile, setProfile] = useState({
    first_name: '',
    last_name: '',
    phone: '',
    avatar_url: ''
  });

  const [twoFactorEnabled, setTwoFactorEnabled] = useState(false);

  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [isChangingPassword, setIsChangingPassword] = useState(false);

  // Same strength rules the Register page enforces.
  const passwordChecks = [
    { label: "At least 8 characters", valid: newPassword.length >= 8 },
    { label: "One uppercase letter", valid: /[A-Z]/.test(newPassword) },
    { label: "One number", valid: /[0-9]/.test(newPassword) },
  ];
  const allPasswordValid = passwordChecks.every((c) => c.valid);

  const [notifications, setNotifications] = useState({
    email_transactions: true,
    email_marketing: false,
    email_security: true,
    email_news: false,
    push_enabled: false,
  });

  const [payment, setPayment] = useState({
    transactionLimits: true,
    internationalPayments: false
  });

  // Payment-link fee-bearer default (CEO order, 2026-10-26): who
  // funds the payment-link platform fee. This account setting is the
  // source of truth — new links start from it, connected apps read it
  // through the developer API (GET /settings), and each link can
  // override it at creation. Stored on profiles.
  const [feePayerDefault, setFeePayerDefault] = useState<FeePayer>('seller');
  const [isSavingFeePayer, setIsSavingFeePayer] = useState(false);
  const { data: platformSettings } = usePlatformSettings();
  const linkFeeRate = Number(platformSettings?.split_platform_fee_percent ?? 2.5);
  const fmtK = (n: number) => `K${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  useEffect(() => {
    if (!user?.id) return;

    const fetchAll = async () => {
      setProfileLoading(true);
      try {
        const [profileRes, notifRes, twoFaRes] = await Promise.all([
          supabase.from('profiles').select('*').eq('id', user.id).single(),
          supabase.from('notification_preferences').select('*').eq('user_id', user.id).maybeSingle(),
          // RPC-only since 20261290: the table (and its secret) is
          // not client-readable; get_2fa_status returns {enabled}.
          (supabase as any).rpc('get_2fa_status'),
        ]);

        if (profileRes.data) {
          setProfile({
            first_name: profileRes.data.first_name || '',
            last_name: profileRes.data.last_name || '',
            phone: profileRes.data.phone || '',
            // Private bucket: display via signed URL (see storageUrls).
            avatar_url: (await resolveSignedUrl('avatars', profileRes.data.avatar_url)) || '',
          });
          setFeePayerDefault(profileRes.data.payment_link_fee_payer === 'buyer' ? 'buyer' : 'seller');
        }

        if (notifRes.data) {
          setNotifications({
            email_transactions: notifRes.data.email_transactions,
            email_marketing: notifRes.data.email_marketing,
            email_security: notifRes.data.email_security,
            email_news: notifRes.data.email_news,
            push_enabled: notifRes.data.push_enabled,
          });
        }

        if (twoFaRes.data) {
          setTwoFactorEnabled(!!twoFaRes.data.enabled);
        }
      } catch (error) {
        console.error('Error fetching settings:', error);
      } finally {
        setProfileLoading(false);
      }
    };

    fetchAll();
  }, [user?.id]);

  const handleProfileUpdate = async () => {
    if (!user?.id) return;
    setIsLoading(true);
    try {
      const { error } = await supabase
        .from('profiles')
        .update({
          first_name: profile.first_name,
          last_name: profile.last_name,
          phone: profile.phone,
        })
        .eq('id', user.id);

      if (error) throw error;
      // Keep every profile reader (dashboard greeting, headers) fresh.
      queryClient.invalidateQueries({ queryKey: ['profile', user.id] });
      toast({ title: "Profile Updated", description: "Your profile has been updated successfully." });
    } catch (error: any) {
      toast({ title: "Update Failed", description: toUserFacingError(error), variant: "destructive" });
    } finally {
      setIsLoading(false);
    }
  };

  const handleFeePayerDefaultSave = async () => {
    if (!user?.id) return;
    setIsSavingFeePayer(true);
    try {
      const { error } = await supabase
        .from('profiles')
        .update({ payment_link_fee_payer: feePayerDefault })
        .eq('id', user.id);
      if (error) throw error;
      queryClient.invalidateQueries({ queryKey: ['profile', user.id] });
      queryClient.invalidateQueries({ queryKey: ['fee-payer-default', user.id] });
      toast({
        title: "Fee setting saved",
        description: feePayerDefault === 'buyer'
          ? "New payment links will add the platform fee on top — buyers pay it and you receive the full price."
          : "New payment links will take the platform fee out of what you receive.",
      });
    } catch (error: any) {
      toast({ title: "Couldn't save", description: toUserFacingError(error), variant: "destructive" });
    } finally {
      setIsSavingFeePayer(false);
    }
  };

  const handlePasswordChange = async () => {
    // In-app change for a signed-in user (QA Wave 4: this used to
    // bounce the user out to the public email-reset flow instead).
    if (!allPasswordValid) {
      toast({ title: "Weak password", description: "Please meet all password requirements.", variant: "destructive" });
      return;
    }
    if (newPassword !== confirmPassword) {
      toast({ title: "Passwords don't match", description: "Please make sure both passwords are the same.", variant: "destructive" });
      return;
    }
    setIsChangingPassword(true);
    try {
      const { error } = await supabase.auth.updateUser({ password: newPassword });
      if (error) throw error;
      void recordSecurityEvent("password_changed");
      setNewPassword('');
      setConfirmPassword('');
      toast({ title: "Password Updated", description: "Your password has been changed. Use it the next time you sign in." });
    } catch (error: any) {
      toast({ title: "Password Change Failed", description: toUserFacingError(error), variant: "destructive" });
    } finally {
      setIsChangingPassword(false);
    }
  };

  const handleNotificationUpdate = async () => {
    if (!user?.id) return;
    setIsLoading(true);
    try {
      const { error } = await supabase
        .from('notification_preferences')
        .upsert({
          user_id: user.id,
          ...notifications,
          updated_at: new Date().toISOString(),
        }, { onConflict: 'user_id' });

      if (error) throw error;
      toast({ title: "Notifications Updated", description: "Your notification preferences have been saved." });
    } catch (error: any) {
      toast({ title: "Update Failed", description: toUserFacingError(error), variant: "destructive" });
    } finally {
      setIsLoading(false);
    }
  };

  const handleLogout = async () => {
    try {
      await signOut();
      toast({ title: "Logged Out", description: "You have been successfully logged out." });
    } catch (error) {
      toast({ title: "Logout Failed", description: "Failed to log out. Please try again.", variant: "destructive" });
    }
  };

  const handleAvatarUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !user?.id) return;

    try {
      const fileExt = file.name.split('.').pop();
      const filePath = `${user.id}/avatar.${fileExt}`;

      const { error: uploadError } = await supabase.storage
        .from('avatars')
        .upload(filePath, file, { upsert: true });

      if (uploadError) throw uploadError;

      // avatars is private: store the object PATH, never a public
      // URL (those are dead links). Display resolves a signed URL.
      const { error: updateError } = await supabase
        .from('profiles')
        .update({ avatar_url: filePath })
        .eq('id', user.id);

      if (updateError) throw updateError;

      const signedUrl = await resolveSignedUrl('avatars', filePath);
      setProfile(prev => ({ ...prev, avatar_url: signedUrl || '' }));
      queryClient.invalidateQueries({ queryKey: ['profile', user.id] });
      toast({ title: "Avatar Updated", description: "Your profile photo has been updated." });
    } catch (error: any) {
      toast({ title: "Upload Failed", description: toUserFacingError(error), variant: "destructive" });
    }
  };

  const navItems = [
    { id: 'profile', label: 'Profile', icon: User, description: 'Personal information' },
    { id: 'appearance', label: 'Appearance', icon: Palette, description: 'Theme & dark mode' },
    { id: 'security', label: 'Security', icon: Shield, description: 'Password & 2FA' },
    { id: 'notifications', label: 'Notifications', icon: Bell, description: 'Email & push alerts' },
    { id: 'payment', label: 'Payment', icon: CreditCard, description: 'Currency & limits' },
  ];

  if (profileLoading) {
    return (
      <div className="min-h-screen flex flex-col bg-background">
        <Header />
        <main className="flex-1 pt-6 pb-16 px-4 sm:px-6 max-w-[1200px] mx-auto w-full" role="status" aria-label="Loading settings">
          <SettingsSkeleton />
        </main>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col bg-background">
      <Header />
      <main className="flex-1 pt-6 pb-16 px-4 sm:px-6 max-w-[1200px] mx-auto w-full">
        {/* Page header */}
        <div className="mb-8">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-greeting text-foreground">Settings</h1>
            <ScopeBadge feature="settings" />
          </div>
          <p className="text-sm text-muted-foreground mt-1">Manage your account preferences</p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-[240px_1fr] gap-6">
          {/* Sidebar nav */}
          <nav className="space-y-1">
            {navItems.map((item) => (
              <button
                key={item.id}
                onClick={() => setActiveSection(item.id)}
                className={`w-full flex items-center gap-3 px-4 py-3 rounded-lg text-left transition-colors ${
                  activeSection === item.id
                    ? 'bg-primary/10 text-primary font-medium'
                    : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                }`}
              >
                <item.icon className="h-4 w-4 shrink-0" />
                <div className="min-w-0">
                  <div className="text-sm">{item.label}</div>
                  <div className="text-xs text-muted-foreground hidden md:block">{item.description}</div>
                </div>
              </button>
            ))}

            <Separator className="my-3" />

            <button
              onClick={handleLogout}
              className="w-full flex items-center gap-3 px-4 py-3 rounded-lg text-left text-destructive hover:bg-destructive/10 transition-colors"
            >
              <LogOut className="h-4 w-4 shrink-0" />
              <span className="text-sm font-medium">Sign Out</span>
            </button>
          </nav>

          {/* Content area */}
          <div className="space-y-6 max-w-xl w-full">
            {/* Appearance */}
            {activeSection === 'appearance' && (
              <Card>
                <CardHeader>
                  <CardTitle className="text-lg">Appearance</CardTitle>
                  <CardDescription>Customize how BMaGlass Pay looks on your device</CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  <div className="grid grid-cols-3 gap-3">
                    {[
                      { value: 'light', label: 'Light', icon: Sun, desc: 'Always light' },
                      { value: 'dark', label: 'Dark', icon: Moon, desc: 'Always dark' },
                      { value: 'system', label: 'System', icon: Monitor, desc: 'Match device' },
                    ].map(opt => (
                      <button
                        key={opt.value}
                        onClick={() => setTheme(opt.value)}
                        className={`flex flex-col items-center gap-2 p-4 rounded-xl border-2 transition-all ${
                          theme === opt.value ? 'border-primary bg-primary/5' : 'border-border hover:border-primary/40'
                        }`}
                      >
                        <opt.icon className="h-6 w-6" />
                        <span className="text-sm font-medium">{opt.label}</span>
                        <span className="text-xs text-muted-foreground">{opt.desc}</span>
                      </button>
                    ))}
                  </div>
                </CardContent>
              </Card>
            )}

            {/* Profile */}
            {activeSection === 'profile' && (
              <Card>
                <CardHeader>
                  <CardTitle className="text-lg">Profile Information</CardTitle>
                  <CardDescription>Update your personal details and profile photo</CardDescription>
                </CardHeader>
                <CardContent className="space-y-6">
                  <div className="flex items-center gap-5">
                    <Avatar className="h-20 w-20 ring-2 ring-border">
                      <AvatarImage src={profile.avatar_url} />
                      <AvatarFallback className="text-lg bg-primary/10 text-primary font-semibold">
                        {profile.first_name?.[0]}{profile.last_name?.[0]}
                      </AvatarFallback>
                    </Avatar>
                    <div>
                      <Label htmlFor="avatar-upload" className="cursor-pointer">
                        <Button variant="outline" size="sm" className="gap-2" asChild>
                          <span>
                            <Camera className="h-4 w-4" />
                            Change Photo
                          </span>
                        </Button>
                      </Label>
                      <input
                        id="avatar-upload"
                        type="file"
                        accept="image/*"
                        className="hidden"
                        onChange={handleAvatarUpload}
                      />
                      <p className="text-xs text-muted-foreground mt-1">JPG, PNG. Max 2MB</p>
                    </div>
                  </div>

                  <div className="space-y-4">
                    <div className="space-y-2">
                      <Label htmlFor="firstName">First Name</Label>
                      <Input
                        id="firstName"
                        value={profile.first_name}
                        onChange={(e) => setProfile({ ...profile, first_name: e.target.value })}
                        className="h-11 rounded-lg"
                      />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="lastName">Last Name</Label>
                      <Input
                        id="lastName"
                        value={profile.last_name}
                        onChange={(e) => setProfile({ ...profile, last_name: e.target.value })}
                        className="h-11 rounded-lg"
                      />
                    </div>
                  </div>

                  <div className="space-y-2">
                    <Label htmlFor="email">Email</Label>
                    <Input id="email" value={user?.email || ""} disabled className="h-11 rounded-lg bg-muted/50" />
                    <p className="text-xs text-muted-foreground">Email cannot be changed</p>
                  </div>

                  <div className="space-y-2">
                    <Label htmlFor="phone">Phone Number</Label>
                    <Input
                      id="phone"
                      value={profile.phone}
                      onChange={(e) => setProfile({ ...profile, phone: e.target.value })}
                      placeholder="+260..."
                      className="h-11 rounded-lg"
                    />
                  </div>

                  <div className="pt-2">
                    <Button onClick={handleProfileUpdate} disabled={isLoading} className="h-11 px-6 rounded-full">
                      {isLoading ? <><Loader2 className="mr-2 h-4 w-4 animate-spin" /> Saving...</> : "Save Changes"}
                    </Button>
                  </div>
                </CardContent>
              </Card>
            )}

            {/* Security */}
            {activeSection === 'security' && (
              <Card>
                <CardHeader>
                  <CardTitle className="text-lg">Security</CardTitle>
                  <CardDescription>Manage your security preferences and authentication</CardDescription>
                </CardHeader>
                <CardContent className="space-y-0">
                  {[
                    {
                      title: 'Two-Factor Authentication',
                      desc: 'Add an extra layer of security to your account',
                      action: (
                        <div className="flex items-center gap-2">
                          <Badge variant={twoFactorEnabled ? "default" : "secondary"} className="text-xs">
                            {twoFactorEnabled ? "On" : "Off"}
                          </Badge>
                          <Button variant="ghost" size="sm" onClick={() => navigate('/two-factor-auth')}>
                            <ChevronRight className="h-4 w-4" />
                          </Button>
                        </div>
                      ),
                    },
                    {
                      title: 'Security Dashboard',
                      desc: 'Review login activity and security events',
                      action: (
                        <Button variant="ghost" size="sm" onClick={() => navigate('/security-settings')}>
                          <ChevronRight className="h-4 w-4" />
                        </Button>
                      ),
                    },
                  ].map((item, i, arr) => (
                    <React.Fragment key={i}>
                      <div className="flex items-center justify-between py-4">
                        <div>
                          <h3 className="text-sm font-medium text-foreground">{item.title}</h3>
                          <p className="text-sm text-muted-foreground">{item.desc}</p>
                        </div>
                        {item.action}
                      </div>
                      {i < arr.length - 1 && <Separator />}
                    </React.Fragment>
                  ))}

                  <Separator />

                  {/* Change password — in-app, while signed in. The
                      emailed reset link below stays as the fallback
                      for users who can't sign in at all. */}
                  <div className="pt-6 space-y-4">
                    <div>
                      <h3 className="text-sm font-medium text-foreground">Change Password</h3>
                      <p className="text-sm text-muted-foreground">Update your account password regularly</p>
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="new-password">New Password</Label>
                      <div className="relative">
                        <Lock className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                        <Input
                          id="new-password"
                          type="password"
                          placeholder="Enter a new password"
                          value={newPassword}
                          onChange={(e) => setNewPassword(e.target.value)}
                          className="pl-10 h-11 rounded-lg"
                          autoComplete="new-password"
                        />
                      </div>
                      {newPassword.length > 0 && (
                        <div className="space-y-1 pt-1">
                          {passwordChecks.map((check, i) => (
                            <div key={i} className="flex items-center gap-2 text-xs">
                              {check.valid ? (
                                <CheckCircle2 className="h-3.5 w-3.5 text-green-500" />
                              ) : (
                                <XCircle className="h-3.5 w-3.5 text-destructive" />
                              )}
                              <span className={check.valid ? "text-green-600 dark:text-green-400" : "text-destructive"}>
                                {check.label}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="confirm-password">Confirm New Password</Label>
                      <div className="relative">
                        <Lock className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                        <Input
                          id="confirm-password"
                          type="password"
                          placeholder="Re-enter your new password"
                          value={confirmPassword}
                          onChange={(e) => setConfirmPassword(e.target.value)}
                          className="pl-10 h-11 rounded-lg"
                          autoComplete="new-password"
                        />
                      </div>
                      {confirmPassword && newPassword !== confirmPassword && (
                        <p className="text-xs text-destructive flex items-center gap-1">
                          <XCircle className="h-3.5 w-3.5" /> Passwords don't match
                        </p>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-4 pt-1">
                      <Button
                        onClick={handlePasswordChange}
                        disabled={isChangingPassword || !newPassword || !confirmPassword}
                        className="h-11 px-6 rounded-full"
                      >
                        {isChangingPassword ? <><Loader2 className="mr-2 h-4 w-4 animate-spin" /> Updating...</> : "Update Password"}
                      </Button>
                      <p className="text-sm text-muted-foreground">
                        Can't sign in?{" "}
                        <Link to="/reset-password" className="text-primary hover:underline font-medium">
                          Reset your password by email
                        </Link>
                      </p>
                    </div>
                  </div>
                </CardContent>
              </Card>
            )}

            {/* Notifications */}
            {activeSection === 'notifications' && (
              <Card>
                <CardHeader>
                  <CardTitle className="text-lg">Notifications</CardTitle>
                  <CardDescription>Choose what you'd like to be notified about</CardDescription>
                </CardHeader>
                <CardContent className="space-y-0">
                  {[
                    { key: 'push_enabled', title: 'Push Notifications', desc: 'Receive notifications on your device' },
                    { key: 'email_transactions', title: 'Transaction Emails', desc: 'Get notified about transactions' },
                    { key: 'email_security', title: 'Security Alerts', desc: 'Receive alerts about security events' },
                    { key: 'email_marketing', title: 'Marketing', desc: 'Promotional content and offers' },
                    { key: 'email_news', title: 'News & Updates', desc: 'Product news and feature updates' },
                  ].map((item, i, arr) => (
                    <React.Fragment key={item.key}>
                      <div className="flex items-center justify-between py-4">
                        <div>
                          <h3 className="text-sm font-medium text-foreground">{item.title}</h3>
                          <p className="text-sm text-muted-foreground">{item.desc}</p>
                        </div>
                        <Switch
                          checked={(notifications as any)[item.key]}
                          onCheckedChange={(checked) =>
                            setNotifications({ ...notifications, [item.key]: checked })
                          }
                        />
                      </div>
                      {i < arr.length - 1 && <Separator />}
                    </React.Fragment>
                  ))}

                  <div className="pt-4">
                    <Button onClick={handleNotificationUpdate} disabled={isLoading} className="h-11 px-6 rounded-full">
                      {isLoading ? <><Loader2 className="mr-2 h-4 w-4 animate-spin" /> Saving...</> : "Save Preferences"}
                    </Button>
                  </div>
                </CardContent>
              </Card>
            )}

            {/* Payment */}
            {activeSection === 'payment' && (
              <Card>
                <CardHeader>
                  <CardTitle className="text-lg">Payment Settings</CardTitle>
                  <CardDescription>Manage your currency and payment preferences</CardDescription>
                </CardHeader>
                <CardContent className="space-y-6">
                  <div className="space-y-2">
                    <Label className="text-sm font-medium">Default Currency</Label>
                    <CurrencySelector />
                    <p className="text-xs text-muted-foreground">Used across the entire app</p>
                  </div>

                  <Separator />

                  {/* Payment-link fee-bearer default — the account-level
                      source of truth (CEO order, 2026-10-26). New links
                      start from this; apps connected with your API key
                      read it automatically. Each link can still be
                      changed when it is created. */}
                  <div className="space-y-3">
                    <div>
                      <h3 className="text-sm font-medium text-foreground">Payment Link Fees</h3>
                      <p className="text-sm text-muted-foreground mt-1">
                        Every payment link carries a {linkFeeRate}% platform fee. Choose who pays it by default.
                        On a {fmtK(100)} link the fee is {fmtK(computePaymentLinkBreakdown(100, linkFeeRate, 'seller').platformFee)}.
                      </p>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2" role="radiogroup" aria-label="Who pays the payment link fee by default">
                      {([
                        {
                          key: 'seller' as FeePayer, title: 'I pay the fee',
                          detail: `Buyers pay exactly the price — on ${fmtK(100)} you receive ${fmtK(computePaymentLinkBreakdown(100, linkFeeRate, 'seller').sellerReceives)}.`,
                        },
                        {
                          key: 'buyer' as FeePayer, title: 'Buyer pays the fee',
                          detail: `The fee is added on top — on ${fmtK(100)} the buyer pays ${fmtK(computePaymentLinkBreakdown(100, linkFeeRate, 'buyer').buyerPays)} and you receive the full ${fmtK(100)}.`,
                        },
                      ]).map(o => (
                        <button
                          key={o.key} type="button" role="radio" aria-checked={feePayerDefault === o.key}
                          onClick={() => setFeePayerDefault(o.key)}
                          className={`text-left rounded-lg border p-3 transition-colors ${feePayerDefault === o.key ? 'border-primary bg-primary/5' : 'border-border hover:border-muted-foreground/40'}`}
                        >
                          <span className="block text-sm font-medium">{o.title}</span>
                          <span className="block text-xs text-muted-foreground mt-1">{o.detail}</span>
                        </button>
                      ))}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      Applies to new links — you can still choose per link when you create one. Apps and plugins
                      connected with your API key use this setting automatically; they have no fee setting of their own.
                    </p>
                    <Button onClick={handleFeePayerDefaultSave} disabled={isSavingFeePayer}>
                      {isSavingFeePayer ? 'Saving...' : 'Save Fee Setting'}
                    </Button>
                  </div>

                  {/* Inactive settings (CEO directive 2026-10-30):
                      these two controls save nothing and are not
                      rendered for regular users; admin tier only. */}
                  {canSee('inactivePaymentSettings') && (
                  <>
                  <Separator />

                  <div className="flex items-center justify-between">
                    <div>
                      <h3 className="text-sm font-medium text-foreground">Transaction Limits</h3>
                      <p className="text-sm text-muted-foreground">Not yet available — daily and monthly limits can't be configured yet, so this setting is disabled and nothing is saved.</p>
                    </div>
                    <Switch
                      checked={payment.transactionLimits}
                      disabled
                    />
                  </div>

                  <Separator />

                  <div className="flex items-center justify-between">
                    <div>
                      <h3 className="text-sm font-medium text-foreground">International Payments</h3>
                      <p className="text-sm text-muted-foreground">Not yet available — this setting isn't active yet, so it is disabled and nothing is saved.</p>
                    </div>
                    <Switch
                      checked={payment.internationalPayments}
                      disabled
                    />
                  </div>
                  </>
                  )}
                </CardContent>
              </Card>
            )}
          </div>
        </div>
      </main>
    </div>
  );
};

export default Settings;
