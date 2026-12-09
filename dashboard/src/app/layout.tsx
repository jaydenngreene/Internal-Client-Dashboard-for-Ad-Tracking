import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import { QueryProvider } from "@/lib/query-provider";
import { AppShell } from "@/components/app-shell";
import { ThemeProvider } from "@/components/theme-provider";
import { InstallAppPrompt } from "@/components/install-app-prompt";
import { AppUpdater } from "@/components/app-updater";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "Kado",
  description: "Full-funnel ad attribution and ROAS reporting",
  applicationName: "Kado",
  // Home-screen app on iOS: opens full screen, no Safari bars.
  appleWebApp: { capable: true, title: "Kado", statusBarStyle: "black-translucent" },
  // Listing icons here replaces Next's automatic app/icon.png link, so the
  // browser-tab icon has to be listed too (it went missing without it).
  icons: {
    icon: [
      { url: "/favicon.ico", sizes: "48x48" },
      { url: "/icons/favicon-32.png", sizes: "32x32", type: "image/png" },
      { url: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
    ],
    apple: [{ url: "/icons/apple-touch-icon-180.png", sizes: "180x180", type: "image/png" }],
  },
  // Next emits the newer `mobile-web-app-capable`; older iOS versions only
  // read the apple-prefixed tag.
  other: { "apple-mobile-web-app-capable": "yes" },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  // Lets the app use the full screen on notched phones; globals.css pads
  // the page by the safe-area insets so nothing sits under the notch/home bar.
  viewportFit: "cover",
  themeColor: "#0a0e17",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      suppressHydrationWarning
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <body className="flex h-full min-h-full bg-background text-foreground">
        <ThemeProvider attribute="class" defaultTheme="dark" enableSystem={false}>
          <QueryProvider>
            <AppShell>{children}</AppShell>
          </QueryProvider>
          <InstallAppPrompt />
          <AppUpdater />
        </ThemeProvider>
      </body>
    </html>
  );
}
