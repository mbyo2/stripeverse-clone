import { toUserFacingError } from "@/utils/userFacingError";

import React, { useState } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import Header from "@/components/Header";
import Footer from "@/components/Footer";
import { Search, MessageCircle, Mail, ExternalLink, ChevronRight, BookOpen, Shield, CreditCard, Smartphone, Users, Loader2 } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { useFeatureVisibility } from "@/hooks/useFeatureVisibility";
import { useAuth } from "@/contexts/AuthContext";
import { supabase } from "@/integrations/supabase/client";
import { Link } from 'react-router';

const Help = () => {
  const [searchTerm, setSearchTerm] = useState('');
  const { user } = useAuth();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [contactForm, setContactForm] = useState({
    name: '',
    email: '',
    subject: '',
    message: ''
  });
  const { toast } = useToast();

  const faqs = [
    { id: '1', question: 'How do I create a virtual card?', answer: 'Virtual cards are coming soon. When they launch, you will create and manage them from your Wallet page. BMaGlass virtual cards are internal wallet cards — a separate balance inside BMaGlass Pay — not card-network cards, so they cannot be used for purchases outside BMaGlass Pay.' },
    { id: '2', question: 'What are the transaction limits?', answer: 'Limits depend on your verification (KYC) status — completing verification raises your limits. BMaGlass Pay has no paid plans or upgrades: everyone uses the same account, and you only pay the percentage fee on each transaction.' },
    { id: '3', question: 'How do I add money to my wallet?', answer: 'Click "Add Money" on your Wallet page. Today you can deposit Bitcoin, or add US dollars with PayPal. Mobile Money (MTN, Airtel, Zamtel) is coming soon through direct connections to each provider.' },
    { id: '4', question: 'Are international transactions supported?', answer: 'Yes, through Bitcoin and PayPal. Virtual cards are coming soon and will work inside BMaGlass Pay only. International transfers may require completed KYC verification.' },
    { id: '5', question: 'How secure are my transactions?', answer: 'Payments are encrypted in transit, accounts support two-factor authentication, and transactions are monitored for fraud. Card payments are not live and we store no card numbers. Plainly: BMaGlass Pay holds no Bank of Zambia licence or authorisation today (guidance awaited from the Bank; not in an approval process) and balances are not insured deposits — see the Compliance and Transparency pages.' },
    { id: '6', question: 'What should I do if my virtual card is compromised?', answer: 'Virtual cards are coming soon, so there is no live card to compromise yet. When they launch, you will be able to freeze a card instantly from your Wallet page and contact support about a replacement.' },
    { id: '7', question: 'How do I complete KYC verification?', answer: 'Navigate to Settings → KYC or go to /kyc directly. Upload your government ID (front & back) and proof of address as files. Your selfie is different: it must be captured live with your camera inside the wizard — file uploads are not accepted for your face, for your security. Verification is reviewed by a person, so it can take longer than a day — we do not promise a fixed turnaround.' },
    { id: '8', question: 'How do refunds and disputes work?', answer: 'Go to Transactions, find the transaction, and click "Dispute". Provide details and any evidence. Disputes must be filed within 30 days; we review them within 3-5 business days and you\'ll receive a notification with the outcome.' },
    { id: '9', question: 'Can I use BMaGlass Pay for my business?', answer: 'Yes! Apply for a Business account through Role Management. You\'ll get access to the merchant dashboard, API keys and webhook management.' },
    { id: '10', question: 'What mobile money providers do you support?', answer: 'Mobile money is coming soon: we are connecting directly to MTN Mobile Money, Airtel Money, and Zamtel Money for deposits and withdrawals. Bitcoin deposits and withdrawals are live today.' },
  ];

  // Guide cards into unfinished features follow the feature
  // registry (CEO directive 2026-10-30) and are not rendered for
  // regular users. The FAQ answers below stay as they are — they
  // already describe mobile money honestly as coming soon.
  const { canSee } = useFeatureVisibility();
  const allGuides = [
    { title: 'Getting Started', description: 'Create your account and make your first transaction', icon: BookOpen, link: '/dashboard' },
    { title: 'KYC Verification', description: 'For the specific features that ask for it — like higher P2P tiers and bigger limits', icon: Users, link: '/kyc' },
    { title: 'Virtual Cards', description: 'Coming soon: internal wallet cards, managed from your Wallet', icon: CreditCard, link: '/wallet' },
    { title: 'Mobile Money', description: 'Coming soon: deposits and withdrawals via direct MTN, Airtel and Zamtel connections', icon: Smartphone, link: '/payment-services' },
    { title: 'Security Settings', description: 'Enable 2FA and review your security dashboard', icon: Shield, link: '/security-settings' },
    { title: 'Business API', description: 'Integrate payments into your website or app', icon: ExternalLink, link: '/api' },
  ];
  const guides = allGuides.filter(
    (guide) =>
      (guide.title !== 'Virtual Cards' || canSee('virtualCards')) &&
      (guide.title !== 'Mobile Money' || canSee('mobileMoney')),
  );

  const handleContactSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSubmitting(true);
    try {
      const { error } = await supabase.from('contact_messages').insert({
        name: contactForm.name,
        email: contactForm.email,
        subject: contactForm.subject,
        message: contactForm.message,
      });
      if (error) throw error;
      toast({ title: "Message Sent", description: "We'll reply by email as soon as we can." });
      setContactForm({ name: '', email: '', subject: '', message: '' });
    } catch (error: any) {
      toast({ title: "Failed to send", description: toUserFacingError(error), variant: "destructive" });
    } finally {
      setIsSubmitting(false);
    }
  };

  const filteredFaqs = faqs.filter(faq =>
    faq.question.toLowerCase().includes(searchTerm.toLowerCase()) ||
    faq.answer.toLowerCase().includes(searchTerm.toLowerCase())
  );

  return (
    <div className="min-h-screen flex flex-col bg-background">
      <Header />
      <main className="flex-1 pt-6 pb-16 px-4 max-w-6xl mx-auto w-full">
        <div className="mb-8 text-center">
          <h1 className="text-4xl font-bold mb-4">How can we help you?</h1>
          <p className="text-xl text-muted-foreground mb-6">
            Find answers, read guides, or send us a message
          </p>
          <div className="max-w-md mx-auto relative">
            <Search className="absolute left-3 top-3 h-5 w-5 text-muted-foreground" />
            <Input
              placeholder="Search for help..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="pl-10 py-3 text-lg"
            />
          </div>
        </div>

        <Tabs defaultValue="faq" className="space-y-6">
          <TabsList className="grid w-full grid-cols-3">
            <TabsTrigger value="faq">FAQ</TabsTrigger>
            <TabsTrigger value="guides">Guides</TabsTrigger>
            <TabsTrigger value="contact">Contact Support</TabsTrigger>
          </TabsList>

          <TabsContent value="faq">
            <Card>
              <CardHeader>
                <CardTitle>Frequently Asked Questions</CardTitle>
              </CardHeader>
              <CardContent>
                <Accordion type="single" collapsible className="w-full">
                  {filteredFaqs.map((faq) => (
                    <AccordionItem key={faq.id} value={faq.id}>
                      <AccordionTrigger className="text-left">{faq.question}</AccordionTrigger>
                      <AccordionContent className="text-muted-foreground">{faq.answer}</AccordionContent>
                    </AccordionItem>
                  ))}
                </Accordion>
                {filteredFaqs.length === 0 && (
                  <p className="text-center py-8 text-muted-foreground">No results. Try different keywords or contact support.</p>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="guides">
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {guides.map((guide, index) => (
                <Link to={guide.link} key={index}>
                  <Card className="cursor-pointer hover:shadow-md transition-shadow h-full">
                    <CardContent className="p-6">
                      <div className="flex items-start gap-4">
                        <div className="p-2 rounded-lg bg-primary/10">
                          <guide.icon className="h-6 w-6 text-primary" />
                        </div>
                        <div className="flex-1">
                          <h3 className="font-medium mb-1">{guide.title}</h3>
                          <p className="text-sm text-muted-foreground">{guide.description}</p>
                        </div>
                        <ChevronRight className="h-5 w-5 text-muted-foreground mt-1" />
                      </div>
                    </CardContent>
                  </Card>
                </Link>
              ))}
            </div>
          </TabsContent>

          <TabsContent value="contact">
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
              <div className="lg:col-span-2">
                <Card>
                  <CardHeader>
                    <CardTitle>Send us a message</CardTitle>
                  </CardHeader>
                  <CardContent>
                    <form onSubmit={handleContactSubmit} className="space-y-4">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                        <div className="space-y-2">
                          <label className="text-sm font-medium">Name</label>
                          <Input value={contactForm.name} onChange={(e) => setContactForm({ ...contactForm, name: e.target.value })} required />
                        </div>
                        <div className="space-y-2">
                          <label className="text-sm font-medium">Email</label>
                          <Input type="email" value={contactForm.email} onChange={(e) => setContactForm({ ...contactForm, email: e.target.value })} required />
                        </div>
                      </div>
                      <div className="space-y-2">
                        <label className="text-sm font-medium">Subject</label>
                        <Input value={contactForm.subject} onChange={(e) => setContactForm({ ...contactForm, subject: e.target.value })} required />
                      </div>
                      <div className="space-y-2">
                        <label className="text-sm font-medium">Message</label>
                        <Textarea value={contactForm.message} onChange={(e) => setContactForm({ ...contactForm, message: e.target.value })} rows={6} required />
                      </div>
                      <Button type="submit" className="w-full" disabled={isSubmitting}>
                        {isSubmitting ? <><Loader2 className="mr-2 h-4 w-4 animate-spin" /> Sending...</> : "Send Message"}
                      </Button>
                    </form>
                  </CardContent>
                </Card>
              </div>

              <div className="space-y-4">
                <Card>
                  <CardHeader><CardTitle>Reach us directly</CardTitle></CardHeader>
                  <CardContent className="space-y-4">
                    <div className="flex items-center space-x-3">
                      <MessageCircle className="h-5 w-5 text-primary" />
                      <div>
                        <p className="font-medium">Support Tickets</p>
                        <p className="text-sm text-muted-foreground">Send us a message — we reply by email</p>
                        <Link to="/support">
                          <Button variant="outline" size="sm" className="mt-1">Contact Support</Button>
                        </Link>
                      </div>
                    </div>
                    <div className="flex items-center space-x-3">
                      <Mail className="h-5 w-5 text-primary" />
                      <div>
                        <p className="font-medium">Contact Form</p>
                        <p className="text-sm text-muted-foreground">No account needed — use the form on our contact page</p>
                        <Link to="/contact">
                          <Button variant="outline" size="sm" className="mt-1">Send a Message</Button>
                        </Link>
                      </div>
                    </div>
                  </CardContent>
                </Card>
              </div>
            </div>
          </TabsContent>
        </Tabs>
      </main>
      <Footer />
    </div>
  );
};

export default Help;
