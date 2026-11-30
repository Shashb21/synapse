import type { Metadata } from "next";
import type { ReactNode } from "react";
import { Inter, JetBrains_Mono } from "next/font/google";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AiOffBanner, AiStatusProvider } from "@/components/platform/ai-status";
import { WalkthroughHost } from "@/components/walkthrough/walkthrough-host";
import { aiState } from "@/modules/kernel/ai-switch";
import "./globals.css";

/** Inter for the interface; JetBrains Mono only for IDs and code (KAN-158). */
const inter = Inter({
  variable: "--font-inter",
  subsets: ["latin"],
});

const jetbrainsMono = JetBrains_Mono({
  variable: "--font-jetbrains-mono",
  subsets: ["latin"],
});

/**
 * Light is the default. A saved "dark" choice is applied before first paint so
 * the page never flashes light; see components/theme-toggle.tsx.
 */
const THEME_SCRIPT = `try{if(localStorage.getItem("synapse-theme")==="dark")document.documentElement.classList.add("dark")}catch(e){}`;

export const metadata: Metadata = {
  title: "Synapse IEGP",
  description:
    "Digital integrated evidence generation plan: evidence needs, gaps, tactics, coverage, residuals, priority, and roadmap.",
};

export default async function RootLayout({
  children,
}: {
  children: ReactNode;
}) {
  // Unavailable AI settings disable affected controls and remain visibly unknown.
  // Effective AI, per section: the admin's master switch AND that section's switch (KAN-53).
  const ai = await aiState().catch(() => null);
  return (
    <html lang="en" className={`${inter.variable} ${jetbrainsMono.variable} h-full`} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body className="flex min-h-full flex-col bg-background font-sans text-foreground">
        <AiStatusProvider enabled={ai?.enabled ?? false} offBy={ai?.off_by ?? null} sections={ai?.sections}>
          <AiOffBanner />
          {!ai ? <p role="alert" className="m-3 text-sm text-destructive">AI settings are unavailable. Reload this page to check them again. If this continues, contact your Synapse administrator.</p> : null}
          <TooltipProvider>{children}</TooltipProvider>
          <WalkthroughHost />
        </AiStatusProvider>
      </body>
    </html>
  );
}
