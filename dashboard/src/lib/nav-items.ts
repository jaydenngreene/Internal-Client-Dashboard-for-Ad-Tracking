import {
  LayoutDashboard,
  Download,
  Megaphone,
  Filter,
  ChartNoAxesCombined,
  UserSearch,
  RefreshCw,
  Mail,
  Layers,
  PieChart,
  FileText,
  Repeat2,
  ListChecks,
  FlaskConical,
  Images,
  Clapperboard,
  Tag,
  Users,
  Settings2,
  HelpCircle,
  ShoppingBag,
  Upload,
  type LucideIcon,
} from "lucide-react";

export interface NavItem {
  slug: string;
  label: string;
  icon: LucideIcon;
  enabled: boolean;
  niches?: string[];
  // Clusters this item under a collapsible sub-header within its section (e.g.
  // "Reporting") instead of rendering it as a flat top-level link — see
  // Sidebar's grouping logic. Items without a group render exactly as before.
  group?: string;
  // Per-niche label override (Phase 2, 2026-07-28) — e.g. "Leads" reads
  // "Customer Buying Journey" for ecom clients, matching that page's own
  // header, without needing a second nav entry or a niche-specific route.
  // Falls back to `label` for any niche not listed here.
  nicheLabels?: Record<string, string>;
}

export interface NavSection {
  label: string;
  items: NavItem[];
}

// Shared by Sidebar (renders the grouped nav) and CommandPalette (searches it) —
// a single source of truth so a new report page only needs to be added once.
// Grouped into labeled sections instead of one flat list: Reports is "what's
// happening," Testing & Automation is "things that watch or act on their own,"
// Configuration is "how this client's data is shaped." `niches` restricts an item
// to clients of that niche (e.g. Subscriptions only makes sense for niche='saas');
// omitted entirely means it shows for every client.
export const NAV_SECTIONS: NavSection[] = [
  {
    label: "Reports",
    items: [
      { slug: "overview", label: "Overview", icon: LayoutDashboard, enabled: true },
      // 2026-12-20: top sellers for the date range and the latest items sold
      // (Shopify order lines). Shopify clients; others see an empty state.
      { slug: "products", label: "Products", icon: ShoppingBag, enabled: true, niches: ["ecommerce", "info_product"] },
      // Creative Patterns and Data-Driven Attribution used to be separate nav
      // items here — folded into Campaigns (2026-08-01 nav consolidation) as
      // cards on its Creative and Campaign tabs respectively, same "same
      // subject, different tab" pattern as the First-Touch/Last-Touch and
      // journey-path work that already lived there. See campaigns-client.tsx.
      // Internal power-user digest (2026-08-06) — every other report's data,
      // one date range, one scroll: not a replacement for the focused tabs
      // below, just a single place to see everything at once instead of
      // hopping between them.
      { slug: "full-report", label: "Full Report", icon: FileText, enabled: true, group: "Reporting" },
      // 2026-12-04 — replaces Gojo (AI chat/insights, removed to avoid API
      // credits): download every number for a date range as a zip of CSVs to
      // load into a Claude project and ask questions there.
      { slug: "export", label: "Data Export", icon: Download, enabled: true, group: "Reporting" },
      { slug: "campaigns", label: "Campaigns", icon: Megaphone, enabled: true, group: "Reporting" },
      // 2026-12-15: top 3 video and static ads (last 90 days, all time) with
      // hook rate, hold rate, retention and click numbers; click an ad for all of it.
      { slug: "creative-performance", label: "Creative", icon: Clapperboard, enabled: true, group: "Reporting" },
      { slug: "funnel", label: "Funnel", icon: Filter, enabled: true, group: "Reporting" },
      { slug: "mmm", label: "Media Mix Model", icon: ChartNoAxesCombined, enabled: true, group: "Reporting" },
      // Facebook-only (2026-08-04) — Meta-attributed purchase counts by age/
      // gender/placement, same source Ads Manager's own breakdown tables use.
      // Shown for every client rather than niche/platform-gated in nav-items
      // itself; an account with no Facebook data just sees each toggle's
      // empty state, same pattern as Campaigns' Source tab hiding itself only
      // once there's a second connected ad platform to roll up against.
      { slug: "ad-breakdown", label: "Ad Breakdown", icon: PieChart, enabled: true, group: "Reporting" },
      {
        slug: "leads",
        label: "Leads",
        icon: UserSearch,
        enabled: true,
        group: "Reporting",
        // Phase 3 (2026-07-28) — every niche gets its own label here,
        // matching lib/niche-vocabulary.ts's pageLabel exactly (the two must
        // never disagree — a mismatch was a real Phase 2 bug, and this list
        // caught itself making that exact mistake for 'other' during
        // verification: the vocabulary's generic fallback is "Conversions",
        // but without an explicit entry here this item would have fallen
        // through to its own base `label` ("Leads") instead — listed
        // explicitly rather than relying on the two fallbacks to agree by
        // coincidence. 'lead_gen' is the one niche genuinely safe to omit:
        // its vocabulary pageLabel ("Leads") IS this item's own base label.
        nicheLabels: {
          ecommerce: "Customer Buying Journey",
          info_product: "Customers",
          saas: "Subscribers",
          call: "Booked Calls",
          other: "Conversions",
        },
      },
      {
        slug: "subscriptions",
        label: "Subscriptions",
        icon: RefreshCw,
        enabled: true,
        niches: ["saas"],
        group: "Reporting",
      },
      { slug: "email-sms", label: "Email & SMS", icon: Mail, enabled: true, group: "Reporting" },
      { slug: "cohorts", label: "Cohorts", icon: Layers, enabled: true, group: "Reporting" },
    ],
  },
  {
    label: "Testing & Automation",
    items: [
      { slug: "remarketing", label: "Remarketing", icon: Repeat2, enabled: true },
      // Pause Candidates/Budget Reallocation/Creative Fatigue/Tracking Health/
      // Invalid Traffic were five separate nav items here, all the same
      // "flagged items, confirm or dismiss" shape — folded into one
      // Recommendations hub with an internal toggle (2026-08-01 nav
      // consolidation). See recommendations-client.tsx.
      { slug: "recommendations", label: "Recommendations", icon: ListChecks, enabled: true },
      // Incrementality/Geo-Lift Testing were two separate nav items running
      // the identical test-card workflow — folded into one Experiments hub.
      // See experiments-client.tsx.
      { slug: "experiments", label: "Experiments", icon: FlaskConical, enabled: true },
      // 2026-12-11 — weekly static ad tests: Slack approvals, Kado builds and judges them.
      { slug: "creative-testing", label: "Creative Testing", icon: Images, enabled: true },
      // 2026-12-21: /kado-ad in the browser: drop in videos and images, give
      // each ad its own copy, and Kado uploads them to Meta and makes the ads.
      { slug: "upload-ads", label: "Upload Ads", icon: Upload, enabled: true },
      // 2026-12-11 — ICA questionnaire form link, status and the finished ICA.
      { slug: "ica", label: "ICA", icon: Users, enabled: true },
    ],
  },
  {
    label: "Configuration",
    items: [
      { slug: "tags", label: "Tags & Stages", icon: Tag, enabled: true },
      { slug: "audiences", label: "Audiences", icon: Users, enabled: true },
      { slug: "settings", label: "Settings", icon: Settings2, enabled: true },
      { slug: "help", label: "Help & Info", icon: HelpCircle, enabled: true },
    ],
  },
];
