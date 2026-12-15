
import React from "react";
import Header from "@/components/Header";
import Footer from "@/components/Footer";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Link } from "react-router";

// Honest empty state (defect wave J, 2026-12-15): this page used to
// list hardcoded placeholder posts with coming-soon badges — titles and
// excerpts for articles that do not exist. No articles are published
// yet, so the page says exactly that and points at the real help
// content instead. When real posts are written, list them here with
// their real dates and authors.
const Blog = () => {
  return (
    <div className="min-h-screen flex flex-col bg-background">
      <Header />
      <main className="flex-1 pt-6 pb-16 px-4 max-w-6xl mx-auto w-full">
        <div className="mb-8">
          <h1 className="text-3xl font-bold mb-2">Blog</h1>
          <p className="text-muted-foreground">
            Guides and explainers from BMaGlass Pay on Bitcoin, wallets, and
            getting paid.
          </p>
        </div>

        <Card>
          <CardHeader>
            <CardTitle className="text-xl">No articles published yet</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <p className="text-muted-foreground">
              We have not published any blog articles yet, so there is nothing
              to read here today. Articles will appear on this page as they
              are written — in the meantime, our Help Centre and FAQ cover
              how BMaGlass Pay works.
            </p>
            <div className="flex flex-wrap gap-3">
              <Button asChild>
                <Link to="/help">Visit the Help Centre</Link>
              </Button>
              <Button variant="outline" asChild>
                <Link to="/faq">Read the FAQ</Link>
              </Button>
            </div>
          </CardContent>
        </Card>
      </main>
      <Footer />
    </div>
  );
};

export default Blog;
