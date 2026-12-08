import type { LucideIcon } from "lucide-react";
import {
  LayoutDashboard,
  Layers,
  FolderOpen,
  UserCheck,
  UserPlus,
  BarChart3,
  Settings,
  CreditCard,
  Trophy,
  Inbox,
  FileText,
  FileBadge,
  Bell,
  Database,
  FileEdit,
  LayoutTemplate,
  DollarSign,
  Wallet,
  Calendar,
  MessageSquare,
  Video,
  Image,
  PlayCircle,
  Mic,
  Award,
  HelpCircle,
  BookOpen,
  Handshake,
  Contact,
  Mail,
  ShieldCheck,
  Shield,
  ChevronRight,
  Images,
  Activity,
  Globe,
  Users,
  Clock,
  TrendingUp,
  Star,
  MailWarning,
  ScrollText,
} from "lucide-react";

// ─── Types ────────────────────────────────────────────────────────────────────

export type NavItem = {
  id: string;
  label: string;
  /** Absolute href for platform nav; relative segment for program nav (without leading slash) */
  href: string;
  icon: LucideIcon;
  children?: NavItem[];
  /** Optional count badge rendered next to the label (e.g. open support tickets). */
  badgeCount?: number;
};

export type NavSection = {
  id: string;
  title?: string;
  items: NavItem[];
};

// ─── Platform Nav ─────────────────────────────────────────────────────────────

export const platformNavSections: NavSection[] = [
  {
    id: "main",
    items: [
      { id: "dashboard", label: "Dashboard", href: "/platform", icon: LayoutDashboard },
    ],
  },
  {
    id: "management",
    title: "Management",
    items: [
      { id: "brands", label: "Brands", href: "/platform/brands", icon: FolderOpen },
      { id: "programs", label: "Programs", href: "/platform/programs", icon: Layers },
      { id: "users", label: "Users", href: "/platform/users", icon: Users },
      { id: "admins", label: "Admins", href: "/platform/admins", icon: UserCheck },
      { id: "roles", label: "Roles & Permissions", href: "/platform/roles", icon: Shield },
      { id: "audit-log", label: "Audit log", href: "/platform/audit", icon: ScrollText },
    ],
  },
  {
    id: "financial",
    title: "Financial",
    items: [
      { id: "payment-gateways", label: "Payment Gateways", href: "/platform/payment-gateways", icon: CreditCard },
      { id: "revenue", label: "Revenue", href: "/platform/revenue", icon: TrendingUp },
    ],
  },
  {
    id: "content",
    title: "Content",
    items: [
      { id: "system-announcements", label: "Announcements", href: "/platform/announcements", icon: Bell },
      { id: "email-templates", label: "Email Templates", href: "/platform/email-templates", icon: Mail },
      { id: "content-templates", label: "Content Templates", href: "/platform/content-templates", icon: LayoutTemplate },
      { id: "system-form-fields", label: "Form Fields", href: "/platform/system-form-fields", icon: FileEdit },
    ],
  },
  {
    id: "insights",
    title: "Insights",
    items: [
      { id: "analytics", label: "Analytics", href: "/platform/analytics", icon: BarChart3 },
      { id: "metrics", label: "Metrics", href: "/platform/metrics", icon: Database },
      { id: "readiness", label: "Publish readiness", href: "/platform/readiness", icon: ShieldCheck },
      { id: "deletion-requests", label: "Account deletions", href: "/platform/deletion-requests", icon: Clock },
    ],
  },
  {
    id: "settings",
    title: "Settings",
    items: [
      { id: "platform-settings", label: "Platform Settings", href: "/platform/settings", icon: Settings },
      { id: "support-access", label: "Support Access", href: "/platform/support-access", icon: ShieldCheck },
    ],
  },
];

// ─── Program Nav ──────────────────────────────────────────────────────────────

/**
 * Hrefs here are relative segments. The AdminShell will prefix them with
 * `/programs/${programId}/` at render time.
 */
export const programNavSections: NavSection[] = [
  {
    id: "main",
    items: [
      { id: "dashboard", label: "Dashboard", href: "", icon: LayoutDashboard },
      {
        id: "analytics",
        label: "Analytics",
        href: "analytics",
        icon: BarChart3,
        children: [
          { id: "analytics-overview", label: "Overview", href: "analytics", icon: BarChart3 },
          { id: "analytics-knowledge-source", label: "Knowledge Source", href: "analytics/knowledge-source", icon: Activity },
          { id: "analytics-nationality", label: "Nationality", href: "analytics/nationality", icon: Globe },
          { id: "analytics-gender", label: "Gender", href: "analytics/gender", icon: Users },
          { id: "analytics-age", label: "Age", href: "analytics/age", icon: Clock },
          { id: "analytics-registrations", label: "Registrations", href: "analytics/registrations", icon: TrendingUp },
          { id: "analytics-ambassadors", label: "Ambassadors", href: "analytics/ambassadors", icon: Star },
        ],
      },
    ],
  },
  {
    id: "financial",
    title: "Financial",
    items: [
      { id: "payments", label: "Payments", href: "payments", icon: CreditCard },
      { id: "revenue", label: "Revenue", href: "revenue", icon: TrendingUp },
    ],
  },
  {
    id: "scoring",
    title: "Scoring",
    items: [
      {
        id: "scoring",
        label: "Scoring",
        href: "scoring",
        icon: Trophy,
        children: [
          { id: "scoring-fully-funded", label: "Fully Funded", href: "scoring/fully-funded", icon: FileBadge },
          { id: "scoring-interview", label: "Interview", href: "scoring/interview", icon: MessageSquare },
          { id: "scoring-rubric", label: "Rubric", href: "scoring/rubric", icon: BookOpen },
        ],
      },
    ],
  },
  {
    id: "users",
    title: "User Management",
    items: [
      {
        id: "participants",
        label: "Participants",
        href: "participants",
        icon: UserCheck,
      },
      {
        id: "ambassadors",
        label: "Ambassadors",
        href: "ambassadors",
        icon: UserPlus,
      },
      {
        id: "ambassadors-recap",
        label: "Affiliate Recap",
        href: "ambassadors/recap",
        icon: TrendingUp,
      },
      {
        id: "partner-contacts",
        label: "Partner contacts",
        href: "contacts",
        icon: Contact,
      },
      {
        id: "support-tickets",
        label: "Support Tickets",
        href: "support-tickets",
        icon: MessageSquare,
      },
    ],
  },
  {
    id: "media",
    title: "Media",
    items: [
      {
        id: "media-library",
        label: "Media Library",
        href: "media",
        icon: Images,
      },
    ],
  },
  {
    id: "program-content",
    title: "Program Content",
    items: [
      {
        id: "submissions",
        label: "Submissions",
        href: "submissions",
        icon: Inbox,
        children: [
          { id: "submissions-agreement-letters", label: "Agreement Letters", href: "submissions/agreement-letters", icon: FileText },
        ],
      },
      {
        id: "documents",
        label: "Documents",
        href: "documents",
        icon: FileText,
        children: [
          { id: "documents-program-documents", label: "Program Documents", href: "documents/program-documents", icon: FileText },
          { id: "documents-loa-template", label: "Invitation Letter Template", href: "documents/loa-template", icon: FileEdit },
          { id: "documents-program-guidelines", label: "Guidelines", href: "documents/program-guidelines", icon: BookOpen },
        ],
      },
      { id: "announcements", label: "Announcements", href: "announcements", icon: Bell },
      { id: "reminders", label: "Emails", href: "emails", icon: MailWarning },
      { id: "partnerships", label: "Partnerships", href: "partnerships", icon: Handshake },
    ],
  },
  {
    id: "configuration",
    title: "Configuration",
    items: [
      {
        id: "master-data",
        label: "Master Data",
        href: "master-data",
        icon: Database,
        children: [
          { id: "program-details", label: "Program Details", href: "master-data/program-details", icon: Layers },
          { id: "submission-form", label: "Submission Form", href: "master-data/submission-form", icon: FileEdit },
          { id: "program-payments", label: "Program Payments", href: "master-data/program-payments", icon: DollarSign },
          { id: "payment-methods", label: "Payment Methods", href: "master-data/payment-methods", icon: Wallet },
          { id: "timelines", label: "Timelines", href: "master-data/timelines", icon: Calendar },
          { id: "program-testimonies", label: "Testimonials", href: "master-data/program-testimonies", icon: MessageSquare },
          { id: "video-testimonies", label: "Video Testimonials", href: "master-data/video-testimonies", icon: Video },
          { id: "program-photos", label: "Photos", href: "master-data/program-photos", icon: Image },
          { id: "program-rundowns", label: "Rundowns", href: "master-data/program-rundowns", icon: PlayCircle },
          { id: "program-speakers", label: "Speakers", href: "master-data/program-speakers", icon: Mic },
          { id: "program-awards", label: "Awards", href: "master-data/program-awards", icon: Award },
          { id: "faqs", label: "FAQs", href: "master-data/faqs", icon: HelpCircle },
        ],
      },
    ],
  },
  {
    id: "settings",
    title: "Settings",
    items: [
      {
        id: "settings",
        label: "Settings",
        href: "settings",
        icon: Settings,
        children: [
          { id: "main-configuration", label: "Main Configuration", href: "settings/main-configuration", icon: Settings },
        ],
      },
    ],
  },
];

// Re-export lucide icons used in sidebar chevron (so sidebar doesn't need its own import)
export { ChevronRight };
