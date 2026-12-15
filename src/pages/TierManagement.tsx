
import React from 'react';
import Header from "@/components/Header";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Link } from "react-router";
import { FeatureList } from "@/components/FeatureAccess";

// Admin console, kept honest after the subscription removal
// (2026-10-26; defect wave J 2026-12-15): there are no subscription
// tiers to manage — this page used to present invented monthly
// plans and tier workflows. Every account is the same account,
// charged only a percentage fee when it transacts. What remains
// useful here is the role-based feature list for the signed-in
// admin account.
const TierManagement = () => {
  return (
    <div className="min-h-screen flex flex-col bg-background">
      <Header />
      <main className="flex-1 pt-6 pb-16 px-4 sm:px-6 max-w-[1200px] mx-auto w-full">
        <div className="mb-8">
          <h1 className="text-greeting mb-2">Feature access</h1>
          <p className="text-muted-foreground">
            BMaGlass Pay has no subscription tiers. Feature access is
            role-based, and every account pays only a percentage fee
            when it transacts.
          </p>
        </div>

        <div className="grid gap-6 lg:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">No tiers, no plans</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <p className="text-sm text-muted-foreground">
                There is nothing to upgrade and no plan to manage.
                The fees on the Pricing page are the only charges,
                each shown before a transaction is confirmed.
              </p>
              <Button variant="outline" asChild>
                <Link to="/pricing">View the fee schedule</Link>
              </Button>
            </CardContent>
          </Card>

          <div>
            <h2 className="text-lg font-semibold mb-3">Features on your account</h2>
            <FeatureList />
          </div>
        </div>
      </main>
    </div>
  );
};

export default TierManagement;
