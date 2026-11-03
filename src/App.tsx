import { useState, useEffect, useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { version as appVersion } from "../package.json";
import { useAccounts } from "./hooks/useAccounts";
import { useForceCloseCodexProcesses } from "./hooks/useForceCloseCodexProcesses";
import { useResetCredits } from "./hooks/useResetCredits";
import {
  AccountCard,
  AccountRow,
  AddAccountModal,
  DeactivationReportModal,
  ReauthAccountModal,
  UpdateChecker,
  requestUpdateCheck,
} from "./components";
import { SelectMenu } from "./components/SelectMenu";
import { WindowsDisplaySettings } from "./components/WindowsDisplaySettings";
import { TimeDisplay } from "./components/TimeDisplay";
import { TimeDisplaySettings } from "./components/TimeDisplaySettings";
import { CodexCloseSettings } from "./components/CodexCloseSettings";
import type {
  AccountWithUsage,
  AppSettings,
  CodexCloseBehavior,
  CodexReopenBehavior,
  CodexProcessInfo,
  DockDisplayMode,
  UsageInfo,
  WarmupFailureInfo,
} from "./types";
import {
  exportFullBackupFile,
  importFullBackupFile,
  isTauriRuntime,
  invokeBackend,
} from "./lib/platform";
import { requestMainWindowClose } from "./lib/windowLifecycle";
import { finishDesktopTransition } from "./lib/desktopReopen";
import { withTimeout } from "./lib/async";
import { getEffectivePlanType } from "./lib/accountPlan";
import { accountHealthBlocksAccountActions } from "./lib/accountHealth";
import {
  applyTheme,
  readStoredTheme,
  readSystemTheme,
  THEME_CHANGED_EVENT,
  THEME_STORAGE_KEY,
  type ResolvedTheme,
  type ThemeMode,
} from "./lib/theme";
import {
  AUTO_WARMUP_ACCOUNTS_STORAGE_KEY,
  AUTO_WARMUP_ALL_CHANGED_EVENT,
  AUTO_WARMUP_LEDGER_STORAGE_KEY,
  TIMED_WARMUP_LEDGER_STORAGE_KEY,
  normalizeTimedWarmupTimes,
  readAutoWarmupAllEnabled,
  readTimedWarmupEnabled,
  readTimedWarmupTimes,
  writeAutoWarmupAllEnabled,
  writeTimedWarmupEnabled,
  writeTimedWarmupTimes,
} from "./lib/autoWarmup";
import {
  getAutoWarmupWindowKey,
  getAutoWarmupWindowKind,
  getDueAutoWarmupWindow,
  type AutoWarmupWindow,
  type AutoWarmupWindowKind,
} from "./lib/autoWarmupPolicy";
import {
  isWarmupModelUnavailable,
  readStoredWarmupFailures,
  truncateNotificationText,
  warmupErrorFingerprint,
  WARMUP_FAILURES_STORAGE_KEY,
  type WarmupFailureLedger,
} from "./lib/warmupFailures";
import "./App.css";
import {
  changeAppLanguage,
  getLanguagePreference,
  subscribeLanguagePreference,
  supportedLanguages,
  SYSTEM_LANGUAGE,
  type AppLanguage,
} from "./i18n";

const AUTO_WARMUP_CHECK_INTERVAL_MS = 30 * 1000;
const AUTO_WARMUP_RETRY_BACKOFF_MS = 60 * 1000;
const WARMUP_ERROR_TOAST_DURATION_MS = 8 * 1000;
const WARMUP_SUCCESS_TOAST_DURATION_MS = 2500;
const WARMUP_NOTIFICATION_COOLDOWN_MS = 30 * 60 * 1000;
const WARMUP_NOTIFICATION_BATCH_DELAY_MS = 750;
const LIMIT_FULL_THRESHOLD = 99.5;
const ACCOUNT_LAYOUT_STORAGE_KEY = "codex-switcher-account-layout";
const SWITCH_ACCOUNT_REQUESTED_EVENT = "tray-switch-account-requested";
const CLOSE_BEHAVIOR_REQUESTED_EVENT = "close-behavior-requested";
interface SwitchAccountRequestedPayload {
  accountId?: string;
}
interface TrayAccountSwitchOutcome {
  status: "switched" | "blocked";
}
interface CloseBehaviorRequestedPayload {
  requestId?: number;
}
interface CodexReopenInfo {
  supported: boolean;
  desktop_count: number;
}
type AccountStatusFilter =
  | "all"
  | "available"
  | "exhausted"
  | "attention"
  | "expiring"
  | "disabled"
  | "api";
type AccountLayoutMode = "list" | "card";
type OtherAccountsSort =
  | "recommended"
  | "deadline_asc"
  | "deadline_desc"
  | "remaining_desc"
  | "remaining_asc"
  | "subscription_asc"
  | "subscription_desc";
type AutoWarmupLedger = Record<
  string,
  {
    lastSuccessfulWarmupAt?: number;
    lastAutoWindowKey?: string;
    lastAutoWindowKind?: AutoWarmupWindowKind;
  }
>;
interface QueuedWarmupNotification {
  accountId: string;
  accountName: string;
  error: string;
}
const appWindow = getCurrentWindow();
const isMacOs =
  typeof navigator !== "undefined" &&
  /(Mac|iPhone|iPod|iPad)/i.test(navigator.userAgent);
const isWindows = isTauriRuntime() && typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);

function readStoredAccountLayout(): AccountLayoutMode {
  if (typeof window === "undefined") return "list";
  try {
    return window.localStorage.getItem(ACCOUNT_LAYOUT_STORAGE_KEY) === "card" ? "card" : "list";
  } catch {
    return "list";
  }
}

function readStoredStringArray(key: string): string[] {
  if (typeof window === "undefined") return [];
  try {
    const parsed = JSON.parse(window.localStorage.getItem(key) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function readStoredAutoWarmupLedger(): AutoWarmupLedger {
  if (typeof window === "undefined") return {};
  try {
    const parsed = JSON.parse(window.localStorage.getItem(AUTO_WARMUP_LEDGER_STORAGE_KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};

    const entries: Array<[string, AutoWarmupLedger[string]]> = [];
    for (const [accountId, value] of Object.entries(parsed)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;

      const entry: AutoWarmupLedger[string] = {};
      if (
        "lastSuccessfulWarmupAt" in value &&
        typeof value.lastSuccessfulWarmupAt === "number"
      ) {
        entry.lastSuccessfulWarmupAt = value.lastSuccessfulWarmupAt;
      }
      if ("lastAutoWindowKey" in value && typeof value.lastAutoWindowKey === "string") {
        entry.lastAutoWindowKey = value.lastAutoWindowKey;
      }
      if (
        "lastAutoWindowKind" in value &&
        (value.lastAutoWindowKind === "session" ||
          value.lastAutoWindowKind === "monthly" ||
          value.lastAutoWindowKind === "weekly")
      ) {
        entry.lastAutoWindowKind = value.lastAutoWindowKind;
      }

      if (Object.keys(entry).length > 0) entries.push([accountId, entry]);
    }
    return Object.fromEntries(entries);
  } catch {
    return {};
  }
}

function readStoredTimedWarmupLedger(): Record<string, string> {
  if (typeof window === "undefined") return {};
  try {
    const parsed = JSON.parse(window.localStorage.getItem(TIMED_WARMUP_LEDGER_STORAGE_KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] =>
          typeof entry[0] === "string" && typeof entry[1] === "string"
      )
    );
  } catch {
    return {};
  }
}

function isLimitFull(usedPercent: number | null | undefined): boolean {
  return usedPercent !== null && usedPercent !== undefined && usedPercent >= LIMIT_FULL_THRESHOLD;
}

function getPreferredUsedPercent(usage: UsageInfo | undefined): number | null | undefined {
  return usage?.primary_used_percent ?? usage?.secondary_used_percent;
}

function getPreferredResetsAt(usage: UsageInfo | undefined): number | null | undefined {
  return usage?.primary_resets_at ?? usage?.secondary_resets_at;
}

function getTimedWarmupTargets(
  accounts: AccountWithUsage[],
  failures: WarmupFailureLedger
): AccountWithUsage[] {
  return accounts.filter(
    (account) =>
      !account.disabled &&
      !accountHealthBlocksAccountActions(account) &&
      !failures[account.id]?.modelUnavailable &&
      account.usage &&
      !account.usageLoading &&
      !account.usage.error &&
      !isLimitFull(account.usage.secondary_used_percent)
  );
}

function App() {
  const { t } = useTranslation();
  const {
    accounts,
    loading,
    error,
    loadAccounts,
    refreshUsage,
    refreshSingleUsage,
    warmupAccount,
    warmupAllAccounts,
    switchAccount,
    deleteAccount,
    renameAccount,
    setAccountDisabled,
    importFromFile,
    addApiAccount,
    exportAccountsSlimText,
    importAccountsSlimText,
    startOAuthLogin,
    completeOAuthLogin,
    reportOAuthPageError,
    reportAccountDeactivationEmail,
    cancelOAuthLogin,
    loadMaskedAccountIds,
    saveMaskedAccountIds,
  } = useAccounts();
  const {
    resetCreditsByAccount,
    refreshResetCredits,
    storeResetCredits,
  } = useResetCredits(accounts);

  const refreshAccountData = useCallback(
    async (accountId: string) => {
      const [usage] = await Promise.all([
        refreshSingleUsage(accountId, { refreshMetadata: true }),
        refreshResetCredits(accountId, true).catch((error) => {
          console.warn("Failed to refresh account reset credits:", error);
          return null;
        }),
      ]);
      return usage;
    },
    [refreshResetCredits, refreshSingleUsage],
  );

  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [reauthAccountId, setReauthAccountId] = useState<string | null>(null);
  const [deactivationReportAccountId, setDeactivationReportAccountId] = useState<string | null>(null);
  const [isConfigModalOpen, setIsConfigModalOpen] = useState(false);
  const [apiConfigAccount, setApiConfigAccount] = useState<AccountWithUsage | null>(null);
  const [apiConfigText, setApiConfigText] = useState("");
  const [apiConfigError, setApiConfigError] = useState<string | null>(null);
  const [isLoadingApiConfig, setIsLoadingApiConfig] = useState(false);
  const [hasLoadedApiConfig, setHasLoadedApiConfig] = useState(false);
  const [isSavingApiConfig, setIsSavingApiConfig] = useState(false);
  const apiConfigRequestRef = useRef(0);
  const [configModalMode, setConfigModalMode] = useState<"slim_export" | "slim_import">(
    "slim_export"
  );
  const [configPayload, setConfigPayload] = useState("");
  const [configModalError, setConfigModalError] = useState<string | null>(null);
  const [configCopied, setConfigCopied] = useState(false);
  const configModalRequestRef = useRef(0);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [isDeletingAccount, setIsDeletingAccount] = useState(false);
  const [deleteAccountError, setDeleteAccountError] = useState<string | null>(null);
  const [processInfo, setProcessInfo] = useState<CodexProcessInfo | null>(null);
  const processInfoRef = useRef<CodexProcessInfo | null>(null);
  const processCheckPromiseRef = useRef<Promise<CodexProcessInfo | null> | null>(null);
  const [pendingTraySwitchAccountId, setPendingTraySwitchAccountId] = useState<string | null>(null);
  const pendingTraySwitchAccountIdRef = useRef<string | null>(null);
  const forceCloseSwitchInProgressRef = useRef(false);
  const traySwitchWorkRef = useRef<Promise<void>>(Promise.resolve());
  const traySwitchClaimedRequestRef = useRef<SwitchAccountRequestedPayload | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isOpeningCodex, setIsOpeningCodex] = useState(false);
  const [isExportingSlim, setIsExportingSlim] = useState(false);
  const [isImportingSlim, setIsImportingSlim] = useState(false);
  const [isExportingFull, setIsExportingFull] = useState(false);
  const [isImportingFull, setIsImportingFull] = useState(false);
  const [isWarmingAll, setIsWarmingAll] = useState(false);
  const [warmingUpId, setWarmingUpId] = useState<string | null>(null);
  const [refreshSuccess, setRefreshSuccess] = useState(false);
  const [warmupToast, setWarmupToast] = useState<{
    message: string;
    isError: boolean;
  } | null>(null);
  const [warmupFailures, setWarmupFailures] = useState<WarmupFailureLedger>(
    readStoredWarmupFailures
  );
  const [autoWarmupAllEnabled, setAutoWarmupAllEnabled] = useState(() => {
    return readAutoWarmupAllEnabled();
  });
  const [autoWarmupAccountIds, setAutoWarmupAccountIds] = useState<Set<string>>(
    () => new Set(readStoredStringArray(AUTO_WARMUP_ACCOUNTS_STORAGE_KEY))
  );
  const [autoWarmupLedger, setAutoWarmupLedger] =
    useState<AutoWarmupLedger>(() => readStoredAutoWarmupLedger());
  const [autoWarmupRunningIds, setAutoWarmupRunningIds] = useState<Set<string>>(
    new Set()
  );
  const [timedWarmupEnabled, setTimedWarmupEnabled] = useState(() =>
    readTimedWarmupEnabled()
  );
  const [timedWarmupTimes, setTimedWarmupTimes] = useState<string[]>(() =>
    readTimedWarmupTimes()
  );
  const [timedWarmupRunning, setTimedWarmupRunning] = useState(false);
  const [timedWarmupDraft, setTimedWarmupDraft] = useState("");
  const [currentPage, setCurrentPage] = useState<"accounts" | "settings">("accounts");
  useLayoutEffect(() => {
    window.scrollTo(0, 0);
  }, [currentPage]);
  const [maskedAccounts, setMaskedAccounts] = useState<Set<string>>(new Set());
  const [otherAccountsSort, setOtherAccountsSort] = useState<OtherAccountsSort>("recommended");
  const [accountLayout, setAccountLayout] = useState<AccountLayoutMode>(readStoredAccountLayout);
  const [accountSearch, setAccountSearch] = useState("");
  const [accountStatusFilter, setAccountStatusFilter] = useState<AccountStatusFilter>("all");
  const [selectedAccountId, setSelectedAccountId] = useState<string | null>(null);
  const [isActionsMenuOpen, setIsActionsMenuOpen] = useState(false);
  const actionsMenuRef = useRef<HTMLDivElement | null>(null);
  const [themeMode, setThemeMode] = useState<ThemeMode>(readStoredTheme);
  const [systemResolvedTheme, setSystemResolvedTheme] = useState<ResolvedTheme>(readSystemTheme);
  const [languagePreference, setLanguagePreference] = useState<AppLanguage>(
    getLanguagePreference
  );
  const [isWindowMaximized, setIsWindowMaximized] = useState(false);
  const [closeBehaviorPromptOpen, setCloseBehaviorPromptOpen] = useState(false);
  const [closeBehaviorDontAskAgain, setCloseBehaviorDontAskAgain] = useState(false);
  const [isCompletingCloseBehavior, setIsCompletingCloseBehavior] = useState(false);
  const [codexCloseBehavior, setCodexCloseBehavior] = useState<CodexCloseBehavior>("ask");
  const [forceCloseSelected, setForceCloseSelected] = useState(false);
  const [codexReopenBehavior, setCodexReopenBehavior] = useState<CodexReopenBehavior>("ask");
  const [reopenCodexSelected, setReopenCodexSelected] = useState(false);
  const [codexReopenInfo, setCodexReopenInfo] = useState<CodexReopenInfo | null>(null);
  const [isCheckingCodexReopen, setIsCheckingCodexReopen] = useState(false);
  const accountsRef = useRef(accounts);
  const autoWarmupAccountIdsRef = useRef(autoWarmupAccountIds);
  const autoWarmupLedgerRef = useRef(autoWarmupLedger);
  const autoWarmupRunningIdsRef = useRef(autoWarmupRunningIds);
  const autoWarmupRetryAfterRef = useRef<Record<string, number>>({});
  const warmupFailuresRef = useRef(warmupFailures);
  const warmupToastTimerRef = useRef<number | null>(null);
  const warmupNotificationLastSentRef = useRef<Record<string, number>>({});
  const queuedWarmupNotificationsRef = useRef<QueuedWarmupNotification[]>([]);
  const warmupNotificationFlushTimerRef = useRef<number | null>(null);
  const timedWarmupRunningRef = useRef(timedWarmupRunning);
  // Tracks the last calendar date (YYYY-MM-DD) each scheduled time fired on,
  // so each time triggers at most once per day.
  const timedWarmupLastFireRef = useRef<Record<string, string>>(readStoredTimedWarmupLedger());
  const resolvedTheme: ResolvedTheme = themeMode === "system" ? systemResolvedTheme : themeMode;

  const updatePendingTraySwitch = useCallback((accountId: string | null) => {
    pendingTraySwitchAccountIdRef.current = accountId;
    setPendingTraySwitchAccountId(accountId);
  }, []);

  const changeAccountLayout = (layout: AccountLayoutMode) => {
    setAccountLayout(layout);
    setSelectedAccountId(null);
    try {
      window.localStorage.setItem(ACCOUNT_LAYOUT_STORAGE_KEY, layout);
    } catch {
      // Keep the in-memory choice even when local persistence is unavailable.
    }
  };

  useEffect(() => {
    accountsRef.current = accounts;
  }, [accounts]);

  useEffect(() => {
    autoWarmupAccountIdsRef.current = autoWarmupAccountIds;
  }, [autoWarmupAccountIds]);

  useEffect(() => {
    autoWarmupRunningIdsRef.current = autoWarmupRunningIds;
  }, [autoWarmupRunningIds]);

  useEffect(() => {
    timedWarmupRunningRef.current = timedWarmupRunning;
  }, [timedWarmupRunning]);

  useEffect(() => {
    try {
      writeTimedWarmupEnabled(timedWarmupEnabled);
    } catch {
      // Ignore storage errors; timed warm-up still works for the current session.
    }
  }, [timedWarmupEnabled]);

  useEffect(() => {
    try {
      writeTimedWarmupTimes(timedWarmupTimes);
    } catch {
      // Ignore storage errors; timed warm-up still works for the current session.
    }
  }, [timedWarmupTimes]);

  useEffect(() => {
    if (loading || error) return;

    const validAccountIds = new Set(accounts.map((account) => account.id));

    setAutoWarmupAccountIds((prev) => {
      const next = new Set(Array.from(prev).filter((id) => validAccountIds.has(id)));
      return next.size === prev.size ? prev : next;
    });

    setAutoWarmupLedger((prev) => {
      const next = Object.fromEntries(
        Object.entries(prev).filter(([accountId]) => validAccountIds.has(accountId))
      );
      return Object.keys(next).length === Object.keys(prev).length ? prev : next;
    });

    setWarmupFailures((prev) => {
      const next = Object.fromEntries(
        Object.entries(prev).filter(([accountId]) => validAccountIds.has(accountId))
      );
      return Object.keys(next).length === Object.keys(prev).length ? prev : next;
    });

    for (const accountId of Object.keys(autoWarmupRetryAfterRef.current)) {
      if (!validAccountIds.has(accountId)) {
        delete autoWarmupRetryAfterRef.current[accountId];
      }
    }
  }, [accounts, error, loading]);

  useEffect(() => {
    warmupFailuresRef.current = warmupFailures;
    try {
      window.localStorage.setItem(
        WARMUP_FAILURES_STORAGE_KEY,
        JSON.stringify(warmupFailures)
      );
    } catch {
      // Ignore storage errors; failure status still works for the current session.
    }

    for (const [accountId, failure] of Object.entries(warmupFailures)) {
      if (failure.modelUnavailable) {
        autoWarmupRetryAfterRef.current[accountId] = Number.POSITIVE_INFINITY;
      } else if (
        autoWarmupRetryAfterRef.current[accountId] === Number.POSITIVE_INFINITY
      ) {
        delete autoWarmupRetryAfterRef.current[accountId];
      }
    }
  }, [warmupFailures]);

  useEffect(() => {
    return () => {
      if (warmupToastTimerRef.current !== null) {
        window.clearTimeout(warmupToastTimerRef.current);
      }
      if (warmupNotificationFlushTimerRef.current !== null) {
        window.clearTimeout(warmupNotificationFlushTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    autoWarmupLedgerRef.current = autoWarmupLedger;
    try {
      window.localStorage.setItem(
        AUTO_WARMUP_LEDGER_STORAGE_KEY,
        JSON.stringify(autoWarmupLedger)
      );
    } catch {
      // Ignore storage errors; auto warm-up still works for the current session.
    }
  }, [autoWarmupLedger]);

  useEffect(() => {
    try {
      writeAutoWarmupAllEnabled(autoWarmupAllEnabled);
    } catch {
      // Ignore storage errors; auto warm-up still works for the current session.
    }

    if (isTauriRuntime()) {
      void import("@tauri-apps/api/event")
        .then(({ emit }) => emit(AUTO_WARMUP_ALL_CHANGED_EVENT, autoWarmupAllEnabled))
        .catch((err) => console.error("Failed to sync tray auto warm-up:", err));
    }
  }, [autoWarmupAllEnabled]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        AUTO_WARMUP_ACCOUNTS_STORAGE_KEY,
        JSON.stringify(Array.from(autoWarmupAccountIds))
      );
    } catch {
      // Ignore storage errors; auto warm-up still works for the current session.
    }
  }, [autoWarmupAccountIds]);

  const handleTitlebarDrag = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (!isTauriRuntime() || event.button !== 0) return;
      void appWindow.startDragging();
    },
    []
  );

  const handleTitlebarDoubleClick = useCallback(() => {
    if (!isTauriRuntime()) return;
    void appWindow.toggleMaximize();
  }, []);

  const toggleMask = (accountId: string) => {
    setMaskedAccounts((prev) => {
      const next = new Set(prev);
      if (next.has(accountId)) {
        next.delete(accountId);
      } else {
        next.add(accountId);
      }
      void saveMaskedAccountIds(Array.from(next));
      return next;
    });
  };

  const allMasked =
    accounts.length > 0 && accounts.every((account) => maskedAccounts.has(account.id));

  const toggleMaskAll = () => {
    setMaskedAccounts((prev) => {
      const shouldMaskAll = !accounts.every((account) => prev.has(account.id));
      const next = shouldMaskAll ? new Set(accounts.map((account) => account.id)) : new Set<string>();
      void saveMaskedAccountIds(Array.from(next));
      return next;
    });
  };

  const checkProcesses = useCallback(() => {
    if (processCheckPromiseRef.current) {
      return processCheckPromiseRef.current;
    }

    const request = invokeBackend<CodexProcessInfo>("check_codex_processes")
      .then((info) => {
        setProcessInfo((prev) => {
          if (
            prev &&
            prev.can_switch === info.can_switch &&
            prev.count === info.count &&
            prev.background_count === info.background_count &&
            prev.pids.length === info.pids.length &&
            prev.pids.every((pid, index) => pid === info.pids[index])
          ) {
            return prev;
          }
          return info;
        });
        processInfoRef.current = info;
        return info;
      })
      .catch((err) => {
        console.error("Failed to check processes:", err);
        processInfoRef.current = null;
        setProcessInfo(null);
        return null;
      })
      .finally(() => {
        processCheckPromiseRef.current = null;
      });

    processCheckPromiseRef.current = request;
    return request;
  }, []);

  // Check processes on mount and periodically
  useEffect(() => {
    checkProcesses();
    const interval = setInterval(checkProcesses, 5000);
    return () => clearInterval(interval);
  }, [checkProcesses]);

  // Load masked accounts from storage on mount
  useEffect(() => {
    loadMaskedAccountIds().then((ids) => {
      if (ids.length > 0) {
        setMaskedAccounts(new Set(ids));
      }
    });
  }, [loadMaskedAccountIds]);

  useEffect(() => {
    if (!isActionsMenuOpen) return;

    const handleClickOutside = (event: MouseEvent) => {
      if (!actionsMenuRef.current) return;
      if (!actionsMenuRef.current.contains(event.target as Node)) {
        setIsActionsMenuOpen(false);
      }
    };

    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [isActionsMenuOpen]);

  useEffect(() => {
    if (!selectedAccountId) return;
    const previousOverflow = document.body.style.overflow;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSelectedAccountId(null);
    };
    document.body.style.overflow = "hidden";
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [selectedAccountId]);

  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;

    const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
    const handleChange = (event?: MediaQueryListEvent) => {
      const matches = event?.matches ?? mediaQuery.matches;
      setSystemResolvedTheme(matches ? "dark" : "light");
    };

    handleChange();
    mediaQuery.addEventListener("change", handleChange);
    return () => {
      mediaQuery.removeEventListener("change", handleChange);
    };
  }, []);

  useEffect(() => {
    applyTheme(themeMode);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, themeMode);
    } catch {
      // Ignore storage errors; theme still works for current session.
    }

    if (isTauriRuntime()) {
      void import("@tauri-apps/api/event")
        .then(({ emit }) => emit(THEME_CHANGED_EVENT, themeMode))
        .catch((err) => console.error("Failed to sync tray theme:", err));
    }
  }, [systemResolvedTheme, themeMode]);

  useEffect(
    () => subscribeLanguagePreference(setLanguagePreference),
    []
  );

  useEffect(() => {
    if (!isTauriRuntime() || isMacOs) return;

    let unlisten: (() => void) | undefined;

    const syncMaximizedState = async () => {
      try {
        setIsWindowMaximized(await appWindow.isMaximized());
      } catch (err) {
        console.error("Failed to read window state:", err);
      }
    };

    void syncMaximizedState();

    appWindow
      .onResized(() => {
        void syncMaximizedState();
      })
      .then((fn) => {
        unlisten = fn;
      })
      .catch((err) => {
        console.error("Failed to watch window resize:", err);
      });

    return () => {
      unlisten?.();
    };
  }, []);

  const handleSwitch = async (accountId: string) => {
    try {
      setSwitchingId(accountId);
      await switchAccount(accountId);
    } catch (err) {
      console.error("Failed to switch account:", err);
      showWarmupToast(
        t("warmup.switchFailed", { error: formatWarmupError(err) }),
        true
      );
    } finally {
      setSwitchingId(null);
    }
  };

  const handleDelete = (accountId: string) => {
    setDeleteAccountError(null);
    setDeleteConfirmId(accountId);
  };

  const handleDeleteConfirm = async () => {
    if (!deleteConfirmId || isDeletingAccount) return;

    const accountId = deleteConfirmId;
    const accountName =
      accounts.find((account) => account.id === accountId)?.name ??
      t("accounts.unknownAccount");
    setIsDeletingAccount(true);
    setDeleteAccountError(null);
    try {
      await deleteAccount(accountId);
      setDeleteConfirmId(null);
      setSelectedAccountId((current) => (current === accountId ? null : current));
      showWarmupToast(t("accounts.deleteSuccess", { name: accountName }));
    } catch (err) {
      console.error("Failed to delete account:", err);
      const reason = formatDeleteError(err);
      setDeleteAccountError(reason);
      showWarmupToast(t("accounts.deleteFailed", { error: reason }), true);
    } finally {
      setIsDeletingAccount(false);
    }
  };

  const openApiConfig = async (account: AccountWithUsage) => {
    const requestId = ++apiConfigRequestRef.current;
    setApiConfigAccount(account);
    setApiConfigText("");
    setApiConfigError(null);
    setIsLoadingApiConfig(true);
    setHasLoadedApiConfig(false);
    try {
      const config = await invokeBackend<string | null>("get_api_account_config", {
        accountId: account.id,
      });
      if (apiConfigRequestRef.current === requestId) {
        setApiConfigText(config ?? "");
        setHasLoadedApiConfig(true);
      }
    } catch (err) {
      if (apiConfigRequestRef.current === requestId) {
        setApiConfigError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (apiConfigRequestRef.current === requestId) {
        setIsLoadingApiConfig(false);
      }
    }
  };

  const closeApiConfig = () => {
    apiConfigRequestRef.current += 1;
    setApiConfigAccount(null);
    setIsLoadingApiConfig(false);
    setHasLoadedApiConfig(false);
    setApiConfigError(null);
  };

  const saveApiConfig = async () => {
    if (!apiConfigAccount || isLoadingApiConfig || !hasLoadedApiConfig || isSavingApiConfig) return;
    try {
      setIsSavingApiConfig(true);
      setApiConfigError(null);
      await invokeBackend("set_api_account_config", {
        accountId: apiConfigAccount.id,
        config: apiConfigText.trim() || null,
      });
      closeApiConfig();
      showWarmupToast(t("apiConfig.saved"));
      void loadAccounts(true).catch((err) => {
        console.error("API config was saved but accounts could not be reloaded:", err);
      });
    } catch (err) {
      setApiConfigError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSavingApiConfig(false);
    }
  };

  const handleRefresh = async () => {
    setIsRefreshing(true);
    setRefreshSuccess(false);
    try {
      await Promise.all([
        refreshUsage(undefined, { refreshMetadata: true }),
        Promise.all(
          accounts
            .filter((account) => account.auth_mode === "chat_g_p_t" && !account.disabled)
            .map((account) => refreshResetCredits(account.id, true).catch((error) => {
              console.warn("Failed to refresh account reset credits:", error);
              return null;
            })),
        ),
      ]);
      setRefreshSuccess(true);
      setTimeout(() => setRefreshSuccess(false), 2000);
    } catch (err) {
      console.error("Failed to refresh usage:", err);
      showWarmupToast(
        t("warmup.refreshFailed", { error: formatWarmupError(err) }),
        true
      );
    } finally {
      setIsRefreshing(false);
    }
  };

  const dismissWarmupToast = useCallback(() => {
    if (warmupToastTimerRef.current !== null) {
      window.clearTimeout(warmupToastTimerRef.current);
      warmupToastTimerRef.current = null;
    }
    setWarmupToast(null);
  }, []);

  const showWarmupToast = useCallback((message: string, isError = false) => {
    if (warmupToastTimerRef.current !== null) {
      window.clearTimeout(warmupToastTimerRef.current);
    }
    setWarmupToast({ message, isError });
    warmupToastTimerRef.current = window.setTimeout(() => {
      warmupToastTimerRef.current = null;
      setWarmupToast(null);
    }, isError ? WARMUP_ERROR_TOAST_DURATION_MS : WARMUP_SUCCESS_TOAST_DURATION_MS);
  }, []);

  const handleLanguageChange = useCallback(async (language: AppLanguage) => {
    try {
      await changeAppLanguage(language);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      showWarmupToast(t("language.changeFailed", { error: message }), true);
    }
  }, [showWarmupToast, t]);

  const formatWarmupError = useCallback((err: unknown) => {
    if (!err) return t("common.unknownError");
    if (err instanceof Error && err.message) return err.message;
    if (typeof err === "string") return err;
    try {
      return JSON.stringify(err);
    } catch {
      return t("common.unknownError");
    }
  }, [t]);

  const formatDeleteError = useCallback((err: unknown) => {
    const message = formatWarmupError(err);
    if (message.startsWith("Cannot switch accounts while ")) {
      return t("accounts.deleteCodexRunning");
    }
    return message;
  }, [formatWarmupError, t]);

  const dismissWarmupFailure = useCallback((accountId: string) => {
    delete autoWarmupRetryAfterRef.current[accountId];
    setWarmupFailures((prev) => {
      if (!prev[accountId]) return prev;
      const next = { ...prev };
      delete next[accountId];
      return next;
    });
  }, []);

  const dismissModelUnavailableFailures = useCallback(() => {
    setWarmupFailures((prev) => {
      const next = Object.fromEntries(
        Object.entries(prev).filter(([accountId, failure]) => {
          if (!failure.modelUnavailable) return true;
          delete autoWarmupRetryAfterRef.current[accountId];
          return false;
        })
      );
      return next;
    });
  }, []);

  const clearWarmupFailure = useCallback((accountId: string) => {
    delete autoWarmupRetryAfterRef.current[accountId];
    setWarmupFailures((prev) => {
      if (!prev[accountId]) return prev;
      const next = { ...prev };
      delete next[accountId];
      return next;
    });
  }, []);

  const recordWarmupFailure = useCallback(
    (accountId: string, error: string): WarmupFailureInfo => {
      const failure: WarmupFailureInfo = {
        error,
        failedAt: Date.now(),
        modelUnavailable: isWarmupModelUnavailable(error),
      };
      if (failure.modelUnavailable) {
        autoWarmupRetryAfterRef.current[accountId] = Number.POSITIVE_INFINITY;
      }
      setWarmupFailures((prev) => ({ ...prev, [accountId]: failure }));
      return failure;
    },
    []
  );

  const flushWarmupFailureNotifications = useCallback(async () => {
    const queued = queuedWarmupNotificationsRef.current;
    queuedWarmupNotificationsRef.current = [];
    if (queued.length === 0 || !isTauriRuntime()) return;

    try {
      const [visible, focused] = await Promise.all([
        appWindow.isVisible(),
        appWindow.isFocused(),
      ]);
      if (visible && focused) return;

      const notifications = await import("@tauri-apps/plugin-notification");
      let permissionGranted = await notifications.isPermissionGranted();
      if (!permissionGranted) {
        permissionGranted = (await notifications.requestPermission()) === "granted";
      }
      if (!permissionGranted) return;

      const groups = new Map<string, QueuedWarmupNotification[]>();
      for (const item of queued) {
        const fingerprint = warmupErrorFingerprint(item.error);
        const group = groups.get(fingerprint) ?? [];
        group.push(item);
        groups.set(fingerprint, group);
      }

      const now = Date.now();
      for (const [fingerprint, group] of groups) {
        const lastSentAt = warmupNotificationLastSentRef.current[fingerprint] ?? 0;
        if (now - lastSentAt < WARMUP_NOTIFICATION_COOLDOWN_MS) continue;

        const error = truncateNotificationText(group[0].error);
        const body =
          group.length === 1
            ? t("warmup.notificationSingle", {
                name: group[0].accountName,
                error,
              })
            : t("warmup.notificationGrouped", { count: group.length, error });
        notifications.sendNotification({
          title: t("warmup.notificationTitle"),
          body: truncateNotificationText(body, 240),
        });
        warmupNotificationLastSentRef.current[fingerprint] = now;
      }
    } catch (err) {
      console.error("Failed to send warm-up system notification:", err);
    }
  }, [t]);

  const queueWarmupFailureNotification = useCallback(
    (accountId: string, accountName: string, error: string) => {
      queuedWarmupNotificationsRef.current.push({ accountId, accountName, error });
      if (warmupNotificationFlushTimerRef.current !== null) return;

      warmupNotificationFlushTimerRef.current = window.setTimeout(() => {
        warmupNotificationFlushTimerRef.current = null;
        void flushWarmupFailureNotifications();
      }, WARMUP_NOTIFICATION_BATCH_DELAY_MS);
    },
    [flushWarmupFailureNotifications]
  );

  const markSuccessfulWarmup = useCallback(
    (accountId: string, timestamp = Date.now(), window?: AutoWarmupWindow) => {
      clearWarmupFailure(accountId);
      setAutoWarmupLedger((prev) => ({
        ...prev,
        [accountId]: {
          lastSuccessfulWarmupAt: timestamp,
          ...(window
            ? {
                lastAutoWindowKey: getAutoWarmupWindowKey(window),
                lastAutoWindowKind: window.kind,
              }
            : {}),
        },
      }));
    },
    [clearWarmupFailure]
  );

  const {
    forceCloseConfirmOpen,
    setForceCloseConfirmOpen,
    isForceClosingCodex,
    forceCloseCodexProcesses,
  } = useForceCloseCodexProcesses({
    checkProcesses,
    showToast: showWarmupToast,
    formatError: formatWarmupError,
  });

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;

    void invokeBackend<AppSettings>("get_app_settings")
      .then((settings) => {
        if (!disposed) {
          setCodexCloseBehavior(settings.codex_close_behavior);
          setCodexReopenBehavior(settings.codex_reopen_behavior);
        }
      })
      .catch((err) => console.error("Failed to load Codex close behavior:", err));

    void import("@tauri-apps/api/event")
      .then(({ listen }) => listen<AppSettings>("settings-changed", ({ payload }) => {
        setCodexCloseBehavior(payload.codex_close_behavior);
        setCodexReopenBehavior(payload.codex_reopen_behavior);
      }))
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch((err) => console.error("Failed to watch Codex close behavior:", err));

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (!forceCloseConfirmOpen) return;
    setForceCloseSelected(codexCloseBehavior === "force");
  }, [codexCloseBehavior, forceCloseConfirmOpen]);

  useEffect(() => {
    if (!forceCloseConfirmOpen || !isTauriRuntime()) return;
    let disposed = false;
    setReopenCodexSelected(codexReopenBehavior === "always");
    setCodexReopenInfo(null);
    setIsCheckingCodexReopen(true);
    void withTimeout(
      invokeBackend<CodexReopenInfo>("get_codex_reopen_info"),
      10_000,
      "Codex desktop inspection timed out",
    )
      .then((info) => {
        if (!disposed) setCodexReopenInfo(info);
      })
      .catch((err) => {
        if (!disposed) {
          setCodexReopenInfo(null);
          console.error("Failed to inspect Codex desktop reopen support:", err);
        }
      })
      .finally(() => {
        if (!disposed) setIsCheckingCodexReopen(false);
      });
    return () => {
      disposed = true;
    };
  }, [codexReopenBehavior, forceCloseConfirmOpen]);

  const openBlockedTraySwitch = useCallback(
    (accountId: string) => {
      updatePendingTraySwitch(accountId);
      setForceCloseConfirmOpen(true);
      void invokeBackend("open_main_window");
    },
    [setForceCloseConfirmOpen, updatePendingTraySwitch]
  );

  const executeTraySwitch = useCallback(
    async (accountId: string) => {
      if (forceCloseSwitchInProgressRef.current) {
        if (!pendingTraySwitchAccountIdRef.current) {
          updatePendingTraySwitch(accountId);
        }
        return;
      }

      try {
        setSwitchingId(accountId);
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const outcome = await invokeBackend<TrayAccountSwitchOutcome>(
            "switch_account_from_tray",
            { accountId }
          );
          if (forceCloseSwitchInProgressRef.current) {
            if (!pendingTraySwitchAccountIdRef.current) {
              updatePendingTraySwitch(accountId);
            }
            return;
          }
          if (outcome.status === "switched") break;

          const latestProcessInfo = await checkProcesses();
          if (forceCloseSwitchInProgressRef.current) {
            if (!pendingTraySwitchAccountIdRef.current) {
              updatePendingTraySwitch(accountId);
            }
            return;
          }
          if (!latestProcessInfo) {
            showWarmupToast(t("warmup.processCheckFailed"), true);
            return;
          }
          if (latestProcessInfo?.can_switch) {
            if (attempt === 0) continue;
            showWarmupToast(t("warmup.switchBlocked"), true);
            return;
          }

          openBlockedTraySwitch(accountId);
          return;
        }

        if (forceCloseSwitchInProgressRef.current) {
          if (!pendingTraySwitchAccountIdRef.current) {
            updatePendingTraySwitch(accountId);
          }
          return;
        }

        updatePendingTraySwitch(null);
        setForceCloseConfirmOpen(false);
        void loadAccounts(true).catch((err) => {
          console.error("Tray account switched but the list could not be reloaded:", err);
        });
        showWarmupToast(t("warmup.switchedFromTray"));
      } catch (err) {
        if (forceCloseSwitchInProgressRef.current) {
          if (!pendingTraySwitchAccountIdRef.current) {
            updatePendingTraySwitch(accountId);
          }
          return;
        }
        console.error("Failed to switch account from tray:", err);
        showWarmupToast(
          t("warmup.switchFailed", { error: formatWarmupError(err) }),
          true
        );
      } finally {
        setSwitchingId((currentId) =>
          currentId === accountId && !forceCloseSwitchInProgressRef.current
            ? null
            : currentId
        );
      }
    },
    [
      checkProcesses,
      formatWarmupError,
      loadAccounts,
      openBlockedTraySwitch,
      setForceCloseConfirmOpen,
      showWarmupToast,
      t,
      updatePendingTraySwitch,
    ]
  );

  const handleTraySwitchRequest = useCallback(
    async (request: SwitchAccountRequestedPayload) => {
      const accountId = request.accountId;
      if (!accountId) return;
      if (forceCloseSwitchInProgressRef.current) {
        updatePendingTraySwitch(accountId);
        return;
      }

      if (processInfoRef.current && !processInfoRef.current.can_switch) {
        const latestProcessInfo = await checkProcesses();
        if (forceCloseSwitchInProgressRef.current) {
          if (!pendingTraySwitchAccountIdRef.current) {
            updatePendingTraySwitch(accountId);
          }
          return;
        }
        if (!latestProcessInfo) {
          showWarmupToast(t("warmup.processCheckFailed"), true);
          return;
        }
        if (!latestProcessInfo.can_switch) {
          openBlockedTraySwitch(accountId);
          return;
        }
      }

      await executeTraySwitch(accountId);
    },
    [
      checkProcesses,
      executeTraySwitch,
      openBlockedTraySwitch,
      showWarmupToast,
      t,
      updatePendingTraySwitch,
    ]
  );

  // Keep the native event subscription mounted across language/render changes.
  // The shared work chain also makes StrictMode effect replays wait for any
  // switch already claimed by the previous listener instance.
  const traySwitchHandlerRef = useRef(handleTraySwitchRequest);
  const traySwitchToastRef = useRef(showWarmupToast);
  const traySwitchErrorFormatterRef = useRef(formatWarmupError);
  const traySwitchTranslatorRef = useRef(t);
  traySwitchHandlerRef.current = handleTraySwitchRequest;
  traySwitchToastRef.current = showWarmupToast;
  traySwitchErrorFormatterRef.current = formatWarmupError;
  traySwitchTranslatorRef.current = t;

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    let unlistenAutoWarmup: (() => void) | undefined;
    let unlistenCloseBehavior: (() => void) | undefined;
    let unlistenTrayPage: (() => void) | undefined;
    let switchDrainRetryTimer: number | undefined;

    void (async () => {
      if (!isTauriRuntime()) return;
      const { listen } = await import("@tauri-apps/api/event");
      let switchDrainRetryCount = 0;
      const drainPendingSwitchRequests = async () => {
        try {
          while (!disposed) {
            const request =
              traySwitchClaimedRequestRef.current ??
              (await invokeBackend<SwitchAccountRequestedPayload | null>(
                "take_pending_tray_switch_request"
              ));
            if (disposed || !request) {
              switchDrainRetryCount = 0;
              return;
            }
            traySwitchClaimedRequestRef.current = request;
            await traySwitchHandlerRef.current(request);
            traySwitchClaimedRequestRef.current = null;
          }
        } catch (err) {
          console.error("Failed to claim a pending tray account switch:", err);
          if (disposed) return;
          if (switchDrainRetryCount < 3) {
            switchDrainRetryCount += 1;
            switchDrainRetryTimer = window.setTimeout(
              scheduleSwitchDrain,
              250 * switchDrainRetryCount
            );
            return;
          }
          switchDrainRetryCount = 0;
          traySwitchToastRef.current(
            traySwitchTranslatorRef.current("warmup.switchFailed", {
              error: traySwitchErrorFormatterRef.current(err),
            }),
            true
          );
        }
      };
      function scheduleSwitchDrain() {
        if (disposed) return;
        if (switchDrainRetryTimer !== undefined) {
          window.clearTimeout(switchDrainRetryTimer);
          switchDrainRetryTimer = undefined;
        }
        traySwitchWorkRef.current = traySwitchWorkRef.current.then(
          drainPendingSwitchRequests,
          drainPendingSwitchRequests
        );
      }

      const unlistenSwitch = await listen(
        SWITCH_ACCOUNT_REQUESTED_EVENT,
        scheduleSwitchDrain
      );
      if (disposed) {
        unlistenSwitch();
        return;
      }
      unlisten = unlistenSwitch;
      // Claim anything queued before the React listener became ready.
      scheduleSwitchDrain();
      const unlistenAutoWarmupEvent = await listen<boolean>(
        AUTO_WARMUP_ALL_CHANGED_EVENT,
        ({ payload }) => {
          if (typeof payload === "boolean") {
            setAutoWarmupAllEnabled(payload);
          }
        }
      );
      if (disposed) {
        unlistenAutoWarmupEvent();
        return;
      }
      unlistenAutoWarmup = unlistenAutoWarmupEvent;
      const unlistenCloseBehaviorEvent = await listen<CloseBehaviorRequestedPayload>(
        CLOSE_BEHAVIOR_REQUESTED_EVENT,
        ({ payload }) => {
          const requestId = payload?.requestId;
          if (typeof requestId === "number") {
            void invokeBackend("ack_close_behavior_prompt", { requestId });
          }
          setCloseBehaviorDontAskAgain(false);
          setCloseBehaviorPromptOpen(true);
        }
      );
      if (disposed) {
        unlistenCloseBehaviorEvent();
        return;
      }
      unlistenCloseBehavior = unlistenCloseBehaviorEvent;
      const unlistenTrayPageEvent = await listen<"accounts" | "settings">(
        "tray-open-page",
        ({ payload }) => {
          if (payload !== "accounts" && payload !== "settings") return;
          setSelectedAccountId(null);
          setCurrentPage(payload);
        }
      );
      if (disposed) {
        unlistenTrayPageEvent();
        return;
      }
      unlistenTrayPage = unlistenTrayPageEvent;
    })();

    return () => {
      disposed = true;
      unlisten?.();
      unlistenAutoWarmup?.();
      unlistenCloseBehavior?.();
      unlistenTrayPage?.();
      if (switchDrainRetryTimer !== undefined) {
        window.clearTimeout(switchDrainRetryTimer);
      }
    };
  }, []);

  const handleCloseBehaviorChoice = useCallback(
    async (mode: DockDisplayMode) => {
      try {
        setIsCompletingCloseBehavior(true);
        await invokeBackend("complete_close_behavior", {
          mode,
          dontAskAgain: closeBehaviorDontAskAgain,
        });
        setCloseBehaviorPromptOpen(false);
      } catch (err) {
        console.error("Failed to complete close behavior:", err);
        showWarmupToast(t("warmup.closeFailed", { error: formatWarmupError(err) }), true);
      } finally {
        setIsCompletingCloseBehavior(false);
      }
    },
    [closeBehaviorDontAskAgain, formatWarmupError, showWarmupToast, t]
  );

  const finishCodexReopen = useCallback(
    async (token: string | null, requested: boolean) => {
      if (!requested) return;
      if (!token) {
        showWarmupToast(t("forceClose.reopenCaptureFailed"), true);
        return;
      }
      try {
        await invokeBackend("reopen_closed_codex_desktop", { token });
      } catch (err) {
        console.error("Failed to reopen the captured Codex desktop:", err);
        showWarmupToast(
          t("forceClose.reopenFailed", { error: formatWarmupError(err) }),
          true,
        );
      }
    },
    [formatWarmupError, showWarmupToast, t],
  );

  const handleForceCloseConfirm = useCallback(async () => {
    if (forceCloseSwitchInProgressRef.current) return;
    forceCloseSwitchInProgressRef.current = true;
    const initialPendingTraySwitchAccountId =
      pendingTraySwitchAccountIdRef.current;
    let inFlightTraySwitchAccountId: string | null = null;
    const clearPendingUnlessReplaced = (expectedAccountId: string | null) => {
      const pendingAccountId = pendingTraySwitchAccountIdRef.current;
      if (pendingAccountId && pendingAccountId !== expectedAccountId) {
        // A newer tray click arrived while the previous operation was in
        // flight. Keep it queued and leave the confirmation available.
        setForceCloseConfirmOpen(true);
        return;
      }
      updatePendingTraySwitch(null);
      setForceCloseConfirmOpen(false);
    };

    try {
      const shouldReopenDesktop = reopenCodexSelected
        && codexReopenInfo?.supported === true
        && codexReopenInfo.desktop_count > 0;
      const closeOutcome = await forceCloseCodexProcesses(
        forceCloseSelected,
        shouldReopenDesktop,
      );
      if (!closeOutcome) {
        clearPendingUnlessReplaced(initialPendingTraySwitchAccountId);
        return;
      }
      const latestProcessInfo = closeOutcome.processInfo;
      if (!latestProcessInfo.can_switch) {
        // The force-close hook closes the confirmation while it reports its
        // result. Keep a tray-triggered confirmation available when some
        // Codex processes survived, so the user can retry or cancel.
        if (pendingTraySwitchAccountIdRef.current) {
          setForceCloseConfirmOpen(true);
        }
        return;
      }

      await finishDesktopTransition(
        {
          canSwitch: latestProcessInfo.can_switch,
          reopenToken: closeOutcome.reopenToken,
        },
        async () => {
          while (true) {
            const accountId = pendingTraySwitchAccountIdRef.current;
            if (!accountId) return true;

            inFlightTraySwitchAccountId = accountId;
            setSwitchingId(accountId);
            let switched = false;
            for (let attempt = 0; attempt < 2; attempt += 1) {
              const outcome = await invokeBackend<TrayAccountSwitchOutcome>(
                "switch_account_from_tray",
                { accountId }
              );
              if (outcome.status === "switched") {
                switched = true;
                break;
              }

              const blockedProcessInfo = await checkProcesses();
              if (!blockedProcessInfo) {
                clearPendingUnlessReplaced(accountId);
                showWarmupToast(t("warmup.processCheckFailed"), true);
                return false;
              }
              if (blockedProcessInfo.can_switch && attempt === 0) continue;
              if (!blockedProcessInfo.can_switch) {
                setForceCloseConfirmOpen(true);
                return false;
              }

              if (pendingTraySwitchAccountIdRef.current !== accountId) break;
              clearPendingUnlessReplaced(accountId);
              showWarmupToast(t("warmup.switchBlocked"), true);
              return false;
            }
            if (!switched) continue;

            // A newer tray choice made while the close/switch transaction was
            // in flight wins. Apply it before reporting completion or reopening.
            if (pendingTraySwitchAccountIdRef.current !== accountId) continue;
            updatePendingTraySwitch(null);
            void loadAccounts(true).catch((err) => {
              console.error("Account switched after closing Codex but the list could not be reloaded:", err);
            });
            showWarmupToast(t("warmup.switchedAfterClose"));
            return true;
          }
        },
        (token) => finishCodexReopen(token, shouldReopenDesktop),
      );
    } catch (err) {
      console.error("Failed to switch account after closing Codex:", err);
      clearPendingUnlessReplaced(inFlightTraySwitchAccountId);
      showWarmupToast(
        t("warmup.switchAfterCloseFailed", { error: formatWarmupError(err) }),
        true
      );
    } finally {
      forceCloseSwitchInProgressRef.current = false;
      setSwitchingId(null);
    }
  }, [
    checkProcesses,
    codexReopenInfo,
    finishCodexReopen,
    forceCloseCodexProcesses,
    forceCloseSelected,
    formatWarmupError,
    loadAccounts,
    reopenCodexSelected,
    setForceCloseConfirmOpen,
    showWarmupToast,
    t,
    updatePendingTraySwitch,
  ]);

  const handleWarmupAccount = async (accountId: string, accountName: string) => {
    try {
      setWarmingUpId(accountId);
      await warmupAccount(accountId);
      markSuccessfulWarmup(accountId);
      showWarmupToast(t("warmup.sentFor", { name: accountName }));
    } catch (err) {
      console.error("Failed to warm up account:", err);
      const error = formatWarmupError(err);
      recordWarmupFailure(accountId, error);
      queueWarmupFailureNotification(accountId, accountName, error);
      showWarmupToast(
        t("warmup.failedFor", { name: accountName, error }),
        true
      );
    } finally {
      setWarmingUpId(null);
    }
  };

  const handleWarmupAll = async () => {
    try {
      setIsWarmingAll(true);
      const summary = await warmupAllAccounts();
      if (summary.total_accounts === 0) {
        showWarmupToast(t("warmup.noneAvailable"), true);
        return;
      }

      const warmedAt = Date.now();
      const failedAccountIds = new Set(summary.failed_account_ids);
      accounts
        .filter(
          (account) =>
            account.auth_mode !== "api_key" &&
            !account.disabled &&
            !accountHealthBlocksAccountActions(account)
        )
        .forEach((account) => {
          if (!failedAccountIds.has(account.id)) {
            markSuccessfulWarmup(account.id, warmedAt);
          }
        });

      const failureDetails =
        summary.failed_accounts && summary.failed_accounts.length > 0
          ? summary.failed_accounts
          : summary.failed_account_ids.map((accountId) => ({
              account_id: accountId,
              error: t("common.unknownError"),
            }));
      for (const failure of failureDetails) {
        const account = accounts.find((item) => item.id === failure.account_id);
        const accountName = account?.name ?? failure.account_id;
        recordWarmupFailure(failure.account_id, failure.error);
        queueWarmupFailureNotification(
          failure.account_id,
          accountName,
          failure.error
        );
      }

      if (summary.failed_account_ids.length === 0) {
        showWarmupToast(
          t("warmup.sentForAll", { count: summary.warmed_accounts })
        );
      } else {
        showWarmupToast(
          t("warmup.summary", {
            warmed: summary.warmed_accounts,
            total: summary.total_accounts,
            failed: summary.failed_account_ids.length,
          }),
          true
        );
      }
    } catch (err) {
      console.error("Failed to warm up all accounts:", err);
      showWarmupToast(t("warmup.allFailed", { error: formatWarmupError(err) }), true);
    } finally {
      setIsWarmingAll(false);
    }
  };

  const toggleAutoWarmupAccount = (accountId: string) => {
    setAutoWarmupAccountIds((prev) => {
      const next = new Set(prev);
      if (next.has(accountId)) {
        next.delete(accountId);
      } else {
        next.add(accountId);
      }
      return next;
    });
  };

  const getDueAutoWarmupForAccount = useCallback(
    (accountId: string, usage: UsageInfo | undefined) => {
      return getDueAutoWarmupWindow(usage, autoWarmupLedgerRef.current[accountId]);
    },
    []
  );

  const getAutoWarmupLabel = useCallback(
    (
      usage: UsageInfo | undefined,
      isEnabled: boolean,
      isRunning: boolean
    ) => {
      if (isRunning) return t("warmup.warming");
      if (!isEnabled) return t("warmup.autoOff");
      if (!usage || usage.error) return t("warmup.autoOn");

      const windowKind = getAutoWarmupWindowKind(usage);
      if (
        (windowKind === "session" || windowKind === "monthly") &&
        isLimitFull(usage.secondary_used_percent)
      ) {
        return t("warmup.waitingWeekly");
      }
      if (windowKind === "session") return t("warmup.autoSession");
      if (windowKind === "monthly") return t("warmup.autoMonthly");
      if (windowKind === "weekly") return t("warmup.autoWeekly");

      return t("warmup.autoOn");
    },
    [t]
  );

  const timedWarmupTargetsReady = useMemo(
    () => {
      const eligibleAccounts = accounts.filter(
        (account) =>
          account.auth_mode === "chat_g_p_t" &&
          !account.disabled &&
          !accountHealthBlocksAccountActions(account) &&
          !warmupFailures[account.id]?.modelUnavailable
      );
      return (
        eligibleAccounts.length > 0 &&
        eligibleAccounts.every((account) => account.usage && !account.usageLoading)
      );
    },
    [accounts, warmupFailures]
  );

  const timedWarmupTargetCount = useMemo(
    () => getTimedWarmupTargets(accounts, warmupFailures).length,
    [accounts, warmupFailures]
  );

  const modelUnavailableFailureCount = useMemo(
    () =>
      Object.values(warmupFailures).filter((failure) => failure.modelUnavailable)
        .length,
    [warmupFailures]
  );

  const backOffAutoWarmupRetry = useCallback((accountId: string) => {
    autoWarmupRetryAfterRef.current[accountId] =
      Date.now() + AUTO_WARMUP_RETRY_BACKOFF_MS;
  }, []);

  const runAutoWarmupForAccount = useCallback(
    async (accountId: string, accountName: string) => {
      setAutoWarmupRunningIds((prev) => new Set(prev).add(accountId));

      try {
        let freshUsage: UsageInfo;
        try {
          freshUsage = await refreshSingleUsage(accountId);
        } catch (err) {
          console.error("Auto warm-up usage refresh failed:", err);
          backOffAutoWarmupRetry(accountId);
          const error = t("warmup.usageRefreshFailed", {
            error: formatWarmupError(err),
          });
          recordWarmupFailure(accountId, error);
          queueWarmupFailureNotification(accountId, accountName, error);
          showWarmupToast(
            t("warmup.autoFailedFor", { name: accountName, error }),
            true
          );
          return;
        }

        const window = getDueAutoWarmupForAccount(accountId, freshUsage);
        if (!window) return;

        await warmupAccount(accountId);
        markSuccessfulWarmup(accountId, Date.now(), window);
        showWarmupToast(
          t("warmup.autoSentForWindow", {
            name: accountName,
            window:
              window.kind === "monthly"
                ? t("warmup.windowMonthly")
                : window.kind === "session"
                  ? t("warmup.windowSession")
                  : t("warmup.windowWeekly"),
          })
        );
      } catch (err) {
        console.error("Auto warm-up failed:", err);
        backOffAutoWarmupRetry(accountId);
        const error = formatWarmupError(err);
        recordWarmupFailure(accountId, error);
        queueWarmupFailureNotification(accountId, accountName, error);
        showWarmupToast(
          t("warmup.autoFailedFor", {
            name: accountName,
            error,
          }),
          true
        );
      } finally {
        setAutoWarmupRunningIds((prev) => {
          const next = new Set(prev);
          next.delete(accountId);
          return next;
        });
      }
    },
    [
      backOffAutoWarmupRetry,
      formatWarmupError,
      getDueAutoWarmupForAccount,
      markSuccessfulWarmup,
      queueWarmupFailureNotification,
      recordWarmupFailure,
      refreshSingleUsage,
      showWarmupToast,
      t,
      warmupAccount,
    ]
  );

  useEffect(() => {
    if (!autoWarmupAllEnabled && autoWarmupAccountIds.size === 0) return;

    const checkAutoWarmup = () => {
      for (const account of accountsRef.current) {
        if (account.disabled || accountHealthBlocksAccountActions(account)) continue;
        if (warmupFailuresRef.current[account.id]?.modelUnavailable) continue;
        const autoEnabled =
          autoWarmupAllEnabled || autoWarmupAccountIdsRef.current.has(account.id);
        if (!autoEnabled || autoWarmupRunningIdsRef.current.has(account.id)) continue;

        const retryAfter = autoWarmupRetryAfterRef.current[account.id];
        if (retryAfter && Date.now() < retryAfter) continue;

        if (!getDueAutoWarmupForAccount(account.id, account.usage)) continue;

        void runAutoWarmupForAccount(account.id, account.name);
      }
    };

    checkAutoWarmup();
    const interval = window.setInterval(
      checkAutoWarmup,
      AUTO_WARMUP_CHECK_INTERVAL_MS
    );

    return () => window.clearInterval(interval);
  }, [
    autoWarmupAccountIds.size,
    autoWarmupAllEnabled,
    getDueAutoWarmupForAccount,
    runAutoWarmupForAccount,
  ]);

  const runTimedWarmup = useCallback(async () => {
    const targets = getTimedWarmupTargets(
      accountsRef.current,
      warmupFailuresRef.current
    );
    if (targets.length === 0) return;

    setTimedWarmupRunning(true);
    try {
      const warmedAt = Date.now();
      let warmed = 0;
      let failed = 0;
      for (const account of targets) {
        try {
          await warmupAccount(account.id);
          markSuccessfulWarmup(account.id, warmedAt);
          warmed += 1;
        } catch (err) {
          console.error("Timed warm-up failed:", err);
          const error = formatWarmupError(err);
          recordWarmupFailure(account.id, error);
          queueWarmupFailureNotification(account.id, account.name, error);
          failed += 1;
        }
      }

      if (failed === 0) {
        showWarmupToast(t("warmup.timedSent", { count: warmed }));
      } else {
        showWarmupToast(t("warmup.timedSummary", { warmed, failed }), true);
      }
    } finally {
      setTimedWarmupRunning(false);
    }
  }, [
    formatWarmupError,
    markSuccessfulWarmup,
    queueWarmupFailureNotification,
    recordWarmupFailure,
    showWarmupToast,
    t,
    warmupAccount,
  ]);

  useEffect(() => {
    if (!timedWarmupEnabled || timedWarmupTimes.length === 0) return;

    const checkTimedWarmup = () => {
      if (timedWarmupRunningRef.current) return;

      const now = new Date();
      const todayKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;
      const currentTime = `${String(now.getHours()).padStart(2, "0")}:${String(
        now.getMinutes()
      ).padStart(2, "0")}`;

      // Only fire during the scheduled minute itself; a missed time (e.g. while
      // asleep) is skipped rather than warmed late at the wrong moment.
      if (!timedWarmupTimes.includes(currentTime)) return;
      if (timedWarmupLastFireRef.current[currentTime] === todayKey) return;
      if (!timedWarmupTargetsReady || timedWarmupTargetCount === 0) return;

      // Mark before running so a slow warm-up can't double-fire on the next tick.
      timedWarmupLastFireRef.current[currentTime] = todayKey;
      try {
        window.localStorage.setItem(
          TIMED_WARMUP_LEDGER_STORAGE_KEY,
          JSON.stringify(timedWarmupLastFireRef.current)
        );
      } catch {
        // Ignore storage errors; timed warm-up still works for the current session.
      }
      void runTimedWarmup();
    };

    checkTimedWarmup();
    const interval = window.setInterval(
      checkTimedWarmup,
      AUTO_WARMUP_CHECK_INTERVAL_MS
    );

    return () => window.clearInterval(interval);
  }, [
    timedWarmupEnabled,
    timedWarmupTimes,
    timedWarmupTargetsReady,
    timedWarmupTargetCount,
    runTimedWarmup,
  ]);

  const handleAddTimedWarmupTime = useCallback(() => {
    const normalized = normalizeTimedWarmupTimes([timedWarmupDraft]);
    if (normalized.length === 0) return;
    setTimedWarmupTimes((prev) =>
      normalizeTimedWarmupTimes([...prev, normalized[0]])
    );
    setTimedWarmupDraft("");
  }, [timedWarmupDraft]);

  const handleRemoveTimedWarmupTime = useCallback((time: string) => {
    setTimedWarmupTimes((prev) => prev.filter((entry) => entry !== time));
  }, []);

  const handleExportSlimText = async () => {
    if (isExportingSlim || isImportingSlim) return;
    const requestId = ++configModalRequestRef.current;
    setConfigModalMode("slim_export");
    setConfigModalError(null);
    setConfigPayload("");
    setConfigCopied(false);
    setIsConfigModalOpen(true);

    try {
      setIsExportingSlim(true);
      const payload = await exportAccountsSlimText();
      if (configModalRequestRef.current !== requestId) return;
      setConfigPayload(payload);
      showWarmupToast(t("backup.slimExported", { count: accounts.length }));
    } catch (err) {
      if (configModalRequestRef.current !== requestId) return;
      console.error("Failed to export slim text:", err);
      const message = err instanceof Error ? err.message : String(err);
      setConfigModalError(message);
      showWarmupToast(t("backup.slimExportFailed"), true);
    } finally {
      if (configModalRequestRef.current === requestId) {
        setIsExportingSlim(false);
      }
    }
  };

  const openImportSlimTextModal = () => {
    if (isExportingSlim || isImportingSlim) return;
    configModalRequestRef.current += 1;
    setConfigModalMode("slim_import");
    setConfigModalError(null);
    setConfigPayload("");
    setConfigCopied(false);
    setIsConfigModalOpen(true);
  };

  const handleImportSlimText = async () => {
    if (!configPayload.trim()) {
      setConfigModalError(t("backup.pasteFirst"));
      return;
    }

    const requestId = ++configModalRequestRef.current;
    try {
      setIsImportingSlim(true);
      setConfigModalError(null);
      const summary = await importAccountsSlimText(configPayload);
      if (configModalRequestRef.current !== requestId) return;
      setMaskedAccounts(new Set());
      setIsConfigModalOpen(false);
      showWarmupToast(
        t("backup.importSummary", {
          imported: summary.imported_count,
          skipped: summary.skipped_count,
          total: summary.total_in_payload,
        })
      );
    } catch (err) {
      if (configModalRequestRef.current !== requestId) return;
      console.error("Failed to import slim text:", err);
      const message = err instanceof Error ? err.message : String(err);
      setConfigModalError(message);
      showWarmupToast(t("backup.slimImportFailed"), true);
    } finally {
      if (configModalRequestRef.current === requestId) {
        setIsImportingSlim(false);
      }
    }
  };

  const closeConfigModal = () => {
    if (isExportingSlim || isImportingSlim) return;
    configModalRequestRef.current += 1;
    setIsConfigModalOpen(false);
  };

  const handleExportFullFile = async () => {
    if (!window.confirm(t("backup.fullProtectionWarning"))) return;
    try {
      setIsExportingFull(true);
      const exported = await exportFullBackupFile(t("fileDialog.exportFull"));
      if (!exported) return;
      showWarmupToast(t("backup.fullExported"));
    } catch (err) {
      console.error("Failed to export full encrypted file:", err);
      showWarmupToast(t("backup.fullExportFailed"), true);
    } finally {
      setIsExportingFull(false);
    }
  };

  const handleImportFullFile = async () => {
    if (!window.confirm(t("backup.fullProtectionWarning"))) return;
    try {
      setIsImportingFull(true);
      const summary = await importFullBackupFile(t("fileDialog.importFull"));
      if (!summary) return;
      try {
        const accountList = await loadAccounts();
        void refreshUsage(accountList).catch((err) => {
          console.error("Full import succeeded but usage refresh failed:", err);
        });
      } catch (err) {
        // The backup is already imported. Keep the success result and let the
        // normal account error UI report that only the follow-up reload failed.
        console.error("Full import succeeded but account reload failed:", err);
      }
      const maskedIds = await loadMaskedAccountIds();
      setMaskedAccounts(new Set(maskedIds));
      showWarmupToast(
        t("backup.importSummary", {
          imported: summary.imported_count,
          skipped: summary.skipped_count,
          total: summary.total_in_payload,
        })
      );
    } catch (err) {
      console.error("Failed to import full encrypted file:", err);
      showWarmupToast(t("backup.fullImportFailed"), true);
    } finally {
      setIsImportingFull(false);
    }
  };

  const handleOpenCodexApp = async () => {
    try {
      setIsOpeningCodex(true);
      await invokeBackend("open_codex_app");
      showWarmupToast(t("codex.opened"));
      setTimeout(() => {
        void checkProcesses();
      }, 1500);
    } catch (err) {
      console.error("Failed to open Codex app:", err);
      showWarmupToast(t("codex.openFailed", { error: formatWarmupError(err) }), true);
    } finally {
      setIsOpeningCodex(false);
    }
  };

  const activeAccount = accounts.find((a) => a.is_active);
  const otherAccounts = accounts.filter((a) => !a.is_active);
  const selectedAccount = accounts.find((account) => account.id === selectedAccountId) ?? null;
  const reauthAccount = accounts.find((account) => account.id === reauthAccountId) ?? null;
  const deactivationReportAccount =
    accounts.find((account) => account.id === deactivationReportAccountId) ?? null;
  const deleteConfirmAccount =
    accounts.find((account) => account.id === deleteConfirmId) ?? null;
  const hasRunningProcesses = processInfo && processInfo.count > 0;
  const pendingTraySwitchAccount = useMemo(
    () => accounts.find((account) => account.id === pendingTraySwitchAccountId),
    [accounts, pendingTraySwitchAccountId]
  );
  const closeConfirmLabel = pendingTraySwitchAccount
    ? t("forceClose.switch")
    : t("forceClose.processes");

  const sortedOtherAccounts = useMemo(() => {
    const getResetDeadline = (resetAt: number | null | undefined) =>
      resetAt ?? Number.POSITIVE_INFINITY;

    const getSubscriptionDeadline = (expiresAt: string | null | undefined) => {
      if (!expiresAt) return null;
      const timestamp = new Date(expiresAt).getTime();
      return Number.isNaN(timestamp) ? null : timestamp;
    };

    const compareOptionalNumber = (
      aValue: number | null,
      bValue: number | null,
      direction: "asc" | "desc"
    ) => {
      if (aValue === null && bValue === null) return 0;
      if (aValue === null) return 1;
      if (bValue === null) return -1;
      return direction === "asc" ? aValue - bValue : bValue - aValue;
    };

    const getRemainingPercent = (usedPercent: number | null | undefined) => {
      if (usedPercent === null || usedPercent === undefined) {
        return Number.NEGATIVE_INFINITY;
      }
      return Math.max(0, 100 - usedPercent);
    };

    return [...otherAccounts].sort((a, b) => {
      if (otherAccountsSort === "recommended") {
        const getRecommendationBucket = (account: AccountWithUsage) => {
          if (account.disabled) return 5;
          if (accountHealthBlocksAccountActions(account)) return 4;
          if (account.auth_mode === "api_key") return 3;
          const used = account.usage?.secondary_used_percent ?? account.usage?.primary_used_percent;
          if (used === null || used === undefined) return 1;
          if (isLimitFull(used)) return 2;
          return 0;
        };
        const bucketDiff = getRecommendationBucket(a) - getRecommendationBucket(b);
        if (bucketDiff !== 0) return bucketDiff;

        const remainingDiff =
          getRemainingPercent(b.usage?.secondary_used_percent ?? b.usage?.primary_used_percent) -
          getRemainingPercent(a.usage?.secondary_used_percent ?? a.usage?.primary_used_percent);
        if (remainingDiff !== 0) return remainingDiff;

        const subscriptionDiff = compareOptionalNumber(
          getSubscriptionDeadline(a.subscription_expires_at),
          getSubscriptionDeadline(b.subscription_expires_at),
          "asc"
        );
        if (subscriptionDiff !== 0) return subscriptionDiff;
        return a.name.localeCompare(b.name);
      }

      if (
        otherAccountsSort === "subscription_asc" ||
        otherAccountsSort === "subscription_desc"
      ) {
        const subscriptionDiff = compareOptionalNumber(
          getSubscriptionDeadline(a.subscription_expires_at),
          getSubscriptionDeadline(b.subscription_expires_at),
          otherAccountsSort === "subscription_asc" ? "asc" : "desc"
        );
        if (subscriptionDiff !== 0) return subscriptionDiff;

        const deadlineDiff =
          getResetDeadline(getPreferredResetsAt(a.usage)) -
          getResetDeadline(getPreferredResetsAt(b.usage));
        if (deadlineDiff !== 0) return deadlineDiff;

        const remainingDiff =
          getRemainingPercent(getPreferredUsedPercent(b.usage)) -
          getRemainingPercent(getPreferredUsedPercent(a.usage));
        if (remainingDiff !== 0) return remainingDiff;

        return a.name.localeCompare(b.name);
      }

      if (otherAccountsSort === "deadline_asc" || otherAccountsSort === "deadline_desc") {
        const deadlineDiff =
          getResetDeadline(getPreferredResetsAt(a.usage)) -
          getResetDeadline(getPreferredResetsAt(b.usage));
        if (deadlineDiff !== 0) {
          return otherAccountsSort === "deadline_asc" ? deadlineDiff : -deadlineDiff;
        }
        const remainingDiff =
          getRemainingPercent(getPreferredUsedPercent(b.usage)) -
          getRemainingPercent(getPreferredUsedPercent(a.usage));
        if (remainingDiff !== 0) return remainingDiff;
        return a.name.localeCompare(b.name);
      }

      const remainingDiff =
        getRemainingPercent(getPreferredUsedPercent(b.usage)) -
        getRemainingPercent(getPreferredUsedPercent(a.usage));
      if (otherAccountsSort === "remaining_desc" && remainingDiff !== 0) {
        return remainingDiff;
      }
      if (otherAccountsSort === "remaining_asc" && remainingDiff !== 0) {
        return -remainingDiff;
      }
      const deadlineDiff =
        getResetDeadline(getPreferredResetsAt(a.usage)) -
        getResetDeadline(getPreferredResetsAt(b.usage));
      if (deadlineDiff !== 0) return deadlineDiff;
      return a.name.localeCompare(b.name);
    });
  }, [otherAccounts, otherAccountsSort]);

  const accountMatchesView = useCallback((account: AccountWithUsage) => {
    const query = accountSearch.trim().toLocaleLowerCase();
    const isExpiringSoon = (expiresAt: string | null | undefined) => {
      if (!expiresAt) return false;
      const timestamp = new Date(expiresAt).getTime();
      return !Number.isNaN(timestamp) && timestamp - Date.now() <= 7 * 24 * 60 * 60 * 1000;
    };
    const getKnownUsedPercent = (account: AccountWithUsage) => {
      if (!account.usage || account.usage.error) return null;
      return account.usage.secondary_used_percent ?? account.usage.primary_used_percent ?? null;
    };
    const isExhausted = (account: AccountWithUsage) =>
      isLimitFull(getKnownUsedPercent(account));

    const matchesSearch =
      query.length === 0 ||
      [account.name, account.email, getEffectivePlanType(account)]
        .filter((value): value is string => Boolean(value))
        .some((value) => value.toLocaleLowerCase().includes(query));
    if (!matchesSearch) return false;

    switch (accountStatusFilter) {
      case "available":
        return (
          !account.disabled &&
          account.auth_mode === "chat_g_p_t" &&
          getKnownUsedPercent(account) !== null &&
          !isExhausted(account)
        );
      case "exhausted":
        return !account.disabled && account.auth_mode === "chat_g_p_t" && isExhausted(account);
      case "attention":
        return Boolean(account.health && account.health.status !== "healthy");
      case "expiring":
        return isExpiringSoon(account.subscription_expires_at);
      case "disabled":
        return account.disabled;
      case "api":
        return account.auth_mode === "api_key";
      default:
        return true;
    }
  }, [accountSearch, accountStatusFilter]);

  const visibleOtherAccounts = useMemo(
    () => sortedOtherAccounts.filter(accountMatchesView),
    [accountMatchesView, sortedOtherAccounts]
  );

  const windowControls = !isMacOs ? (
    <div className="flex shrink-0 items-center gap-1">
      <button
        onClick={() => {
          void appWindow.minimize();
        }}
        className="flex h-8 w-8 items-center justify-center rounded-md text-gray-500 transition-colors hover:bg-gray-100 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-gray-100"
        data-tooltip={t("window.minimize")}
        data-tooltip-placement="bottom"
      >
        <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor">
          <path d="M5 12h14" strokeWidth="2" strokeLinecap="round" />
        </svg>
      </button>
      <button
        onClick={() => {
          void appWindow.toggleMaximize();
        }}
        className="flex h-8 w-8 items-center justify-center rounded-md text-gray-500 transition-colors hover:bg-gray-100 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-gray-100"
        data-tooltip={isWindowMaximized ? t("window.restore") : t("window.maximize")}
        data-tooltip-placement="bottom"
      >
        {isWindowMaximized ? (
          <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor">
            <path d="M9 9h10v10H9z" strokeWidth="2" />
            <path d="M5 15V5h10" strokeWidth="2" strokeLinecap="round" />
          </svg>
        ) : (
          <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor">
            <rect x="5" y="5" width="14" height="14" strokeWidth="2" />
          </svg>
        )}
      </button>
      <button
        onClick={() => {
          void requestMainWindowClose(invokeBackend).catch((err) => {
            console.error("Failed to hide main window:", err);
          });
        }}
        className="flex h-8 w-8 items-center justify-center rounded-md text-gray-500 transition-colors hover:bg-red-500 hover:text-white dark:text-gray-400 dark:hover:bg-red-500 dark:hover:text-white"
        data-tooltip={t("window.close")}
        data-tooltip-placement="bottom"
      >
        <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor">
          <path d="M6 6l12 12M18 6L6 18" strokeWidth="2" strokeLinecap="round" />
        </svg>
      </button>
    </div>
  ) : null;

  const accountLayoutToggle = (
    <div
      className="inline-flex shrink-0 rounded-xl border border-gray-200 bg-gray-50 p-1 dark:border-gray-700 dark:bg-gray-950"
      role="group"
      aria-label={t("accounts.layout")}
    >
      <button
        type="button"
        onClick={() => changeAccountLayout("list")}
        aria-pressed={accountLayout === "list"}
        aria-label={t("accounts.layoutList")}
        data-tooltip={t("accounts.layoutList")}
        className={`flex h-8 w-8 items-center justify-center rounded-lg transition-colors ${
          accountLayout === "list"
            ? "bg-gray-900 text-white shadow-sm dark:bg-gray-100 dark:text-gray-900"
            : "text-gray-500 hover:bg-white dark:text-gray-400 dark:hover:bg-gray-800"
        }`}
      >
        <svg className="h-4 w-4" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
          <path d="M6.5 5h9M6.5 10h9M6.5 15h9" strokeLinecap="round" />
          <circle cx="3.5" cy="5" r=".75" fill="currentColor" stroke="none" />
          <circle cx="3.5" cy="10" r=".75" fill="currentColor" stroke="none" />
          <circle cx="3.5" cy="15" r=".75" fill="currentColor" stroke="none" />
        </svg>
      </button>
      <button
        type="button"
        onClick={() => changeAccountLayout("card")}
        aria-pressed={accountLayout === "card"}
        aria-label={t("accounts.layoutCard")}
        data-tooltip={t("accounts.layoutCard")}
        className={`flex h-8 w-8 items-center justify-center rounded-lg transition-colors ${
          accountLayout === "card"
            ? "bg-gray-900 text-white shadow-sm dark:bg-gray-100 dark:text-gray-900"
            : "text-gray-500 hover:bg-white dark:text-gray-400 dark:hover:bg-gray-800"
        }`}
      >
        <svg className="h-4 w-4" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
          <rect x="3" y="3" width="5.5" height="5.5" rx="1" />
          <rect x="11.5" y="3" width="5.5" height="5.5" rx="1" />
          <rect x="3" y="11.5" width="5.5" height="5.5" rx="1" />
          <rect x="11.5" y="11.5" width="5.5" height="5.5" rx="1" />
        </svg>
      </button>
    </div>
  );

  const accountBrowserToolbar = (
    <div className="mb-3 rounded-2xl border border-gray-200 bg-white p-3 shadow-sm dark:border-gray-800 dark:bg-gray-900">
      <div className="flex flex-col gap-3 md:flex-row md:items-center">
        <div className="relative min-w-0 flex-1">
          <svg className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" strokeLinecap="round" />
          </svg>
          <input
            type="search"
            value={accountSearch}
            onChange={(event) => setAccountSearch(event.target.value)}
            placeholder={t("accounts.searchPlaceholder")}
            aria-label={t("accounts.searchPlaceholder")}
            className="h-10 w-full rounded-xl border border-gray-200 bg-gray-50 pl-9 pr-3 text-sm text-gray-900 outline-none transition-shadow placeholder:text-gray-400 focus:border-gray-300 focus:ring-2 focus:ring-gray-200 dark:border-gray-700 dark:bg-gray-950 dark:text-gray-100 dark:placeholder:text-gray-500 dark:focus:border-gray-600 dark:focus:ring-gray-800"
          />
        </div>

        <div className="min-w-0 flex-1 md:flex-none">
          <SelectMenu
            id="other-accounts-sort"
            value={otherAccountsSort}
            onChange={(value) => setOtherAccountsSort(value as OtherAccountsSort)}
            ariaLabel={t("accounts.sort")}
            options={[
              { value: "recommended", label: t("accounts.sortRecommended") },
              { value: "deadline_asc", label: t("accounts.sortResetAsc") },
              { value: "deadline_desc", label: t("accounts.sortResetDesc") },
              { value: "remaining_desc", label: t("accounts.sortRemainingDesc") },
              { value: "remaining_asc", label: t("accounts.sortRemainingAsc") },
              { value: "subscription_asc", label: t("accounts.sortExpiryAsc") },
              { value: "subscription_desc", label: t("accounts.sortExpiryDesc") },
            ]}
          />
        </div>
      </div>

      <div className="mt-3 flex gap-2 overflow-x-auto pb-0.5">
        {([
          ["all", t("accounts.filterAll")],
          ["available", t("accounts.filterAvailable")],
          ["exhausted", t("accounts.filterExhausted")],
          ["attention", t("accounts.filterAttention")],
          ["expiring", t("accounts.filterExpiring")],
          ["disabled", t("accounts.filterDisabled")],
          ["api", t("accounts.filterApi")],
        ] as Array<[AccountStatusFilter, string]>).map(([value, label]) => (
          <button
            key={value}
            type="button"
            onClick={() => setAccountStatusFilter(value)}
            className={`shrink-0 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
              accountStatusFilter === value
                ? "bg-gray-900 text-white dark:bg-gray-100 dark:text-gray-900"
                : "bg-gray-100 text-gray-600 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700"
            }`}
          >
            {label}
          </button>
        ))}
      </div>
    </div>
  );

  const renderAccountManagementCard = (account: AccountWithUsage) => (
    <AccountCard
      key={account.id}
      account={account}
      onSwitch={() => {
        if (!account.is_active) void handleSwitch(account.id);
      }}
      onWarmup={() => handleWarmupAccount(account.id, account.name)}
      onDelete={() => handleDelete(account.id)}
      onRefresh={() => refreshAccountData(account.id)}
      onReauthorize={() => setReauthAccountId(account.id)}
      onReportDeactivation={() => setDeactivationReportAccountId(account.id)}
      onRevalidate={() => refreshSingleUsage(account.id)}
      onRename={(newName) => renameAccount(account.id, newName)}
      onToggleDisabled={() => setAccountDisabled(account.id, !account.disabled)}
      onEditApiConfig={() => void openApiConfig(account)}
      switching={switchingId === account.id}
      switchDisabled={hasRunningProcesses ?? false}
      warmingUp={
        isWarmingAll ||
        warmingUpId === account.id ||
        autoWarmupRunningIds.has(account.id)
      }
      masked={maskedAccounts.has(account.id)}
      onToggleMask={() => toggleMask(account.id)}
      autoWarmupEnabled={autoWarmupAllEnabled || autoWarmupAccountIds.has(account.id)}
      autoWarmupManagedByAll={autoWarmupAllEnabled}
      autoWarmupLabel={getAutoWarmupLabel(
        account.usage,
        autoWarmupAllEnabled || autoWarmupAccountIds.has(account.id),
        autoWarmupRunningIds.has(account.id)
      )}
      onToggleAutoWarmup={() => toggleAutoWarmupAccount(account.id)}
      warmupFailure={warmupFailures[account.id]}
      onDismissWarmupFailure={() => dismissWarmupFailure(account.id)}
      resetCredits={resetCreditsByAccount[account.id] ?? null}
      onResetCreditsLoaded={storeResetCredits}
      statsDefaultOpen={false}
      compact
    />
  );

  return (
    <div className="min-h-screen bg-gray-50 text-gray-900 dark:bg-gray-950 dark:text-gray-100">
      <header className="sticky top-0 z-40 border-b border-gray-200 bg-white dark:border-gray-800 dark:bg-gray-900">
        {currentPage === "settings" ? (
          <div className={`mx-auto flex min-h-14 max-w-5xl items-center gap-3 px-3 py-2 ${isMacOs ? "pl-20" : ""}`}>
            <button
              onClick={() => setCurrentPage("accounts")}
              className="group inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-gray-200 bg-white text-gray-500 shadow-sm transition-colors hover:border-gray-300 hover:bg-gray-50 hover:text-gray-900 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-400 dark:hover:border-gray-600 dark:hover:bg-gray-800 dark:hover:text-gray-100"
              aria-label={t("settings.backToAccounts")}
              data-tooltip={t("settings.backToAccounts")}
            >
              <svg aria-hidden="true" className="h-4 w-4 transition-transform group-hover:-translate-x-0.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M19 12H5" />
                <path d="m12 19-7-7 7-7" />
              </svg>
            </button>
            <h1 className="text-xl font-bold tracking-tight text-gray-900 dark:text-gray-100">{t("settings.title")}</h1>
            <div
              onMouseDown={handleTitlebarDrag}
              onDoubleClick={handleTitlebarDoubleClick}
              className="h-10 min-w-6 flex-1 select-none cursor-default"
            />
            {windowControls}
          </div>
        ) : (
          <div className={`mx-auto max-w-5xl px-3 ${isMacOs ? "pl-20" : ""}`}>
            <div className="relative flex h-12 items-center gap-3">
              <h1 className="shrink-0 text-xl font-bold tracking-tight text-gray-900 dark:text-gray-100">
                Codex Switcher
              </h1>
              <div
                onMouseDown={handleTitlebarDrag}
                onDoubleClick={handleTitlebarDoubleClick}
                className="h-10 min-w-4 flex-1 cursor-default select-none"
              />
              <TimeDisplay />
              {windowControls}
            </div>

            <div className="flex min-h-14 items-center gap-2 border-t border-gray-100 dark:border-gray-800">
              <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
                {processInfo && (
                    <div className="inline-flex shrink-0 items-center gap-1">
                      <span
                        className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap px-2 py-0.5 rounded-md text-xs border ${hasRunningProcesses
                            ? "bg-green-50 text-green-700 border-green-200 dark:bg-green-900/30 dark:text-green-300 dark:border-green-700"
                            : "bg-gray-100 text-gray-500 border-gray-200 dark:bg-gray-800 dark:text-gray-400 dark:border-gray-700"
                          }`}
                      >
                        <span
                          className={`inline-block w-1.5 h-1.5 rounded-full ${hasRunningProcesses ? "bg-green-500" : "bg-gray-400"
                            }`}
                        ></span>
                        <span>
                          {hasRunningProcesses
                            ? t("header.codexRunning", { count: processInfo.count })
                            : t("header.codexRunning", { count: 0 })}
                        </span>
                      </span>
                      {hasRunningProcesses && (
                        <button
                          onClick={() => {
                            updatePendingTraySwitch(null);
                            setForceCloseConfirmOpen(true);
                          }}
                          disabled={isForceClosingCodex}
                          className="inline-flex shrink-0 items-center whitespace-nowrap rounded-md border border-amber-200 bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-700 transition-colors hover:bg-amber-100 disabled:opacity-50 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-300 dark:hover:bg-amber-900/30"
                          data-tooltip={t("header.forceCloseTitle")}
                        >
                          {t("header.forceClose")}
                        </button>
                      )}
                    </div>
                )}
                {isTauriRuntime() && processInfo && !hasRunningProcesses && (
                    <button
                      onClick={handleOpenCodexApp}
                      disabled={isOpeningCodex}
                      className="inline-flex shrink-0 items-center whitespace-nowrap rounded-md border border-blue-200 bg-blue-50 px-2 py-0.5 text-xs font-medium text-blue-700 transition-colors hover:bg-blue-100 disabled:opacity-50 dark:border-blue-800 dark:bg-blue-900/20 dark:text-blue-300 dark:hover:bg-blue-900/30"
                      data-tooltip={t("header.openCodex")}
                    >
                      {isOpeningCodex ? t("header.opening") : t("header.openCodex")}
                    </button>
                )}
              </div>

              <div className="flex shrink-0 items-center justify-end gap-1">
              {currentPage === "accounts" && (
                <>
              <button
                onClick={toggleMaskAll}
                className="flex h-9 w-8 shrink-0 items-center justify-center rounded-lg bg-gray-100 text-gray-700 transition-colors hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
                data-tooltip={allMasked ? t("header.showAll") : t("header.hideAll")}
              >
                {allMasked ? (
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21"
                    />
                  </svg>
                ) : (
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
                  </svg>
                )}
              </button>
              <button
                onClick={handleRefresh}
                disabled={
                  isRefreshing ||
                  !accounts.some(
                    (account) => account.auth_mode === "chat_g_p_t" && !account.disabled
                  )
                }
                className="flex h-9 w-8 shrink-0 items-center justify-center rounded-lg bg-gray-100 text-gray-700 transition-colors hover:bg-gray-200 disabled:opacity-50 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
                data-tooltip={isRefreshing ? t("header.refreshingAll") : t("header.refreshAll")}
              >
                <span className={isRefreshing ? "animate-spin inline-block" : ""}>↻</span>
              </button>
              <button
                onClick={handleWarmupAll}
                disabled={
                  isWarmingAll ||
                  !accounts.some(
                    (account) => account.auth_mode === "chat_g_p_t" && !account.disabled
                      && !accountHealthBlocksAccountActions(account)
                  )
                }
                className="flex h-9 w-8 shrink-0 items-center justify-center rounded-lg bg-gray-100 text-gray-700 transition-colors hover:bg-gray-200 disabled:opacity-50 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
                data-tooltip={t("header.warmupAll")}
              >
                <span className={isWarmingAll ? "animate-pulse" : ""}>⚡</span>
              </button>
                </>
              )}
              <button
                onClick={() =>
                  setThemeMode((prev) =>
                    prev === "system"
                      ? resolvedTheme === "dark"
                        ? "light"
                        : "dark"
                      : prev === "dark"
                        ? "light"
                        : "dark"
                  )
                }
                className="flex h-9 w-8 shrink-0 items-center justify-center rounded-lg bg-gray-100 text-lg text-gray-700 transition-colors hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
                data-tooltip={
                  themeMode === "system"
                    ? t("header.systemMode")
                    : resolvedTheme === "dark"
                      ? t("header.lightMode")
                      : t("header.darkMode")
                }
                aria-label={
                  themeMode === "system"
                    ? t("header.systemMode")
                    : resolvedTheme === "dark"
                      ? t("header.lightMode")
                      : t("header.darkMode")
                }
              >
                {themeMode === "system" ? "◐" : resolvedTheme === "dark" ? "☀" : "☾"}
              </button>

              <button
                onClick={() => {
                  setIsActionsMenuOpen(false);
                  setCurrentPage("settings");
                }}
                className="flex h-9 w-8 shrink-0 items-center justify-center rounded-lg bg-gray-100 text-gray-700 transition-colors hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
                data-tooltip={t("settings.title")}
                aria-label={t("settings.title")}
              >
                <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                  <circle cx="12" cy="12" r="3.25" />
                  <path d="M19.4 15a1.7 1.7 0 00.34 1.88l.06.06-2.83 2.83-.06-.06A1.7 1.7 0 0015 19.4a1.7 1.7 0 00-1.4 1.6H9.6A1.7 1.7 0 008.6 19.4a1.7 1.7 0 00-1.88.34l-.06.06-2.83-2.83.06-.06A1.7 1.7 0 004.6 15 1.7 1.7 0 003 13.6V9.6A1.7 1.7 0 004.6 8.6a1.7 1.7 0 00-.34-1.88l-.06-.06 2.83-2.83.06.06A1.7 1.7 0 009 4.6 1.7 1.7 0 0010.4 3h4A1.7 1.7 0 0015.4 4.6a1.7 1.7 0 001.88-.34l.06-.06 2.83 2.83-.06.06A1.7 1.7 0 0019.4 9a1.7 1.7 0 001.6 1.4v4a1.7 1.7 0 00-1.6.6z" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>

              {currentPage === "accounts" && (
              <div className="relative" ref={actionsMenuRef}>
                <button
                  onClick={() => setIsActionsMenuOpen((prev) => !prev)}
                  className="h-9 shrink-0 whitespace-nowrap rounded-lg bg-gray-900 px-2 text-sm font-medium text-white transition-colors hover:bg-gray-800 dark:bg-black dark:hover:bg-neutral-900"
                >
                  {t("header.accountMenu")} ▾
                </button>
                {isActionsMenuOpen && (
                  <div className="absolute right-0 z-50 mt-2 w-56 rounded-xl border border-gray-200 bg-white p-2 text-gray-700 shadow-xl dark:border-neutral-800 dark:bg-black dark:text-white">
                    <button
                      onClick={() => {
                        setIsActionsMenuOpen(false);
                        setIsAddModalOpen(true);
                      }}
                      className="w-full rounded-lg px-3 py-2 text-left text-sm transition-colors hover:bg-gray-100 dark:text-white dark:hover:bg-neutral-900"
                    >
                      {t("header.addAccount")}
                    </button>
                    <button
                      onClick={() => {
                        setIsActionsMenuOpen(false);
                        void handleExportSlimText();
                      }}
                      disabled={isExportingSlim}
                      className="w-full rounded-lg px-3 py-2 text-left text-sm transition-colors hover:bg-gray-100 disabled:opacity-50 dark:text-white dark:hover:bg-neutral-900"
                    >
                      {isExportingSlim ? t("backup.exporting") : t("backup.exportSlim")}
                    </button>
                    <button
                      onClick={() => {
                        setIsActionsMenuOpen(false);
                        openImportSlimTextModal();
                      }}
                      disabled={isImportingSlim}
                      className="w-full rounded-lg px-3 py-2 text-left text-sm transition-colors hover:bg-gray-100 disabled:opacity-50 dark:text-white dark:hover:bg-neutral-900"
                    >
                      {isImportingSlim ? t("backup.importing") : t("backup.importSlim")}
                    </button>
                    <button
                      onClick={() => {
                        setIsActionsMenuOpen(false);
                        void handleExportFullFile();
                      }}
                      disabled={isExportingFull || isImportingFull}
                      className="w-full rounded-lg px-3 py-2 text-left text-sm transition-colors hover:bg-gray-100 disabled:opacity-50 dark:text-white dark:hover:bg-neutral-900"
                    >
                      {isExportingFull ? t("backup.exporting") : t("backup.exportFull")}
                    </button>
                    <button
                      onClick={() => {
                        setIsActionsMenuOpen(false);
                        void handleImportFullFile();
                      }}
                      disabled={isImportingFull || isExportingFull}
                      className="w-full rounded-lg px-3 py-2 text-left text-sm transition-colors hover:bg-gray-100 disabled:opacity-50 dark:text-white dark:hover:bg-neutral-900"
                    >
                      {isImportingFull ? t("backup.importing") : t("backup.importFull")}
                    </button>
                  </div>
                )}
              </div>
              )}
              {accountLayoutToggle}
            </div>
          </div>
        </div>
        )}
      </header>

      {/* Main Content */}
      <main className="mx-auto max-w-5xl px-4 py-5 sm:px-6">
        {currentPage === "settings" ? (
          <div className="mx-auto max-w-3xl space-y-6">
            <section>
              <h3 className="mb-3 text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                {t("settings.warmupSection")}
              </h3>
              <div className="overflow-hidden rounded-2xl border border-gray-200 bg-white shadow-sm dark:border-gray-800 dark:bg-gray-900">
                <div className="flex items-center justify-between gap-6 p-5">
                  <div>
                    <div className="font-semibold text-gray-900 dark:text-gray-100">
                      {t("settings.autoWarmup")}
                    </div>
                    <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
                      {t("settings.autoWarmupDescription")}
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={autoWarmupAllEnabled}
                    aria-label={t("settings.autoWarmup")}
                    onClick={() => setAutoWarmupAllEnabled((enabled) => !enabled)}
                    className={`relative h-7 w-12 shrink-0 rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-gray-900 ${
                      autoWarmupAllEnabled ? "bg-emerald-500" : "bg-gray-300 dark:bg-gray-700"
                    }`}
                  >
                    <span aria-hidden="true" className={`absolute left-0 top-1 h-5 w-5 rounded-full bg-white shadow-sm transition-transform ${autoWarmupAllEnabled ? "translate-x-6" : "translate-x-1"}`} />
                  </button>
                </div>

                <div className="border-t border-gray-100 dark:border-gray-800">
                  <div className="flex items-center justify-between gap-6 p-5">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-gray-900 dark:text-gray-100">
                          {t("settings.timedWarmup")}
                        </span>
                        {timedWarmupRunning && (
                          <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:bg-amber-900/30 dark:text-amber-300">
                            {t("warmup.timedWarming")}
                          </span>
                        )}
                      </div>
                      <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
                        {t("settings.timedWarmupDescription")}
                      </p>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={timedWarmupEnabled}
                      aria-label={t("settings.timedWarmup")}
                      onClick={() => setTimedWarmupEnabled((enabled) => !enabled)}
                      className={`relative h-7 w-12 shrink-0 rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-gray-900 ${
                        timedWarmupEnabled ? "bg-emerald-500" : "bg-gray-300 dark:bg-gray-700"
                      }`}
                    >
                      <span aria-hidden="true" className={`absolute left-0 top-1 h-5 w-5 rounded-full bg-white shadow-sm transition-transform ${timedWarmupEnabled ? "translate-x-6" : "translate-x-1"}`} />
                    </button>
                  </div>

                  {timedWarmupEnabled && (
                    <div className="border-t border-gray-100 bg-gray-50/70 px-5 py-4 dark:border-gray-800 dark:bg-gray-950/40">
                      <div className="flex flex-wrap gap-2">
                        {timedWarmupTimes.length === 0 ? (
                          <p className="py-1 text-sm italic text-gray-400 dark:text-gray-500">
                            {t("header.noTimes")}
                          </p>
                        ) : (
                          timedWarmupTimes.map((time) => (
                            <div key={time} className="inline-flex items-center gap-2 rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm shadow-sm dark:border-gray-700 dark:bg-gray-800">
                              <span className="font-mono font-medium text-gray-800 dark:text-gray-100">{time}</span>
                              <button
                                onClick={() => handleRemoveTimedWarmupTime(time)}
                                className="text-gray-400 transition-colors hover:text-red-500"
                                data-tooltip={t("header.removeTime", { time })}
                                aria-label={t("header.removeTime", { time })}
                              >
                                ✕
                              </button>
                            </div>
                          ))
                        )}
                      </div>
                      <div className="mt-3 flex max-w-xs items-center gap-2">
                        <input
                          type="time"
                          value={timedWarmupDraft}
                          onChange={(event) => setTimedWarmupDraft(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === "Enter") handleAddTimedWarmupTime();
                          }}
                          aria-label={t("settings.warmupTime")}
                          className="h-10 min-w-0 flex-1 rounded-lg border border-gray-300 bg-white px-3 text-sm text-gray-800 outline-none transition-shadow focus:border-gray-400 focus:ring-2 focus:ring-gray-200 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100 dark:focus:ring-gray-700"
                        />
                        <button
                          onClick={handleAddTimedWarmupTime}
                          disabled={!timedWarmupDraft}
                          className="h-10 rounded-lg bg-gray-900 px-4 text-sm font-semibold text-white transition-colors hover:bg-gray-800 disabled:opacity-40 dark:bg-gray-100 dark:text-gray-900 dark:hover:bg-gray-200"
                        >
                          {t("common.add")}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </section>

            <section>
              <h3 className="mb-3 text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                {t("settings.appearanceSection")}
              </h3>
              <div className="flex flex-col gap-4 rounded-2xl border border-gray-200 bg-white p-5 shadow-sm dark:border-gray-800 dark:bg-gray-900 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <div className="font-semibold text-gray-900 dark:text-gray-100">
                    {t("settings.themeMode")}
                  </div>
                  <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
                    {t("settings.themeDescription")}
                  </p>
                </div>
                <div
                  className="flex shrink-0 flex-wrap gap-1 rounded-xl border border-gray-200 bg-gray-50 p-1 dark:border-gray-700 dark:bg-gray-950"
                  role="group"
                  aria-label={t("settings.themeMode")}
                >
                  {([
                    ["system", "themeSystem"],
                    ["light", "themeLight"],
                    ["dark", "themeDark"],
                  ] as const).map(([mode, labelKey]) => (
                    <button
                      key={mode}
                      type="button"
                      aria-pressed={themeMode === mode}
                      onClick={() => setThemeMode(mode)}
                      className={`rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
                        themeMode === mode
                          ? "bg-gray-900 text-white shadow-sm dark:bg-gray-100 dark:text-gray-900"
                          : "text-gray-600 hover:bg-white hover:text-gray-900 dark:text-gray-300 dark:hover:bg-gray-800 dark:hover:text-gray-100"
                      }`}
                    >
                      {t(`settings.${labelKey}`)}
                    </button>
                  ))}
                </div>
              </div>
            </section>

            <section>
              <h3 className="mb-3 text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                {t("settings.languageSection")}
              </h3>
              <div className="flex items-center justify-between gap-6 rounded-2xl border border-gray-200 bg-white p-5 shadow-sm dark:border-gray-800 dark:bg-gray-900">
                <div>
                  <div className="font-semibold text-gray-900 dark:text-gray-100">{t("language.label")}</div>
                  <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">{t("settings.languageDescription")}</p>
                </div>
                <SelectMenu
                  value={languagePreference}
                  onChange={(value) => void handleLanguageChange(value as AppLanguage)}
                  ariaLabel={t("language.label")}
                  options={[
                    { value: SYSTEM_LANGUAGE, label: t("language.system") },
                    ...supportedLanguages.map(({ code, label }) => ({ value: code, label })),
                  ]}
                />
              </div>
            </section>
            <TimeDisplaySettings />
            <CodexCloseSettings />
            {isWindows && <WindowsDisplaySettings section="floating" />}
            {isWindows && <WindowsDisplaySettings section="taskbar" />}
            <section>
              <h3 className="mb-3 text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                {t("settings.updateSection")}
              </h3>
              <div className="flex flex-col gap-4 rounded-2xl border border-gray-200 bg-white p-5 shadow-sm dark:border-gray-800 dark:bg-gray-900 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-gray-900 dark:text-gray-100">Codex Switcher</span>
                    <span className="rounded-full bg-gray-100 px-2.5 py-0.5 text-xs font-semibold tabular-nums text-gray-600 dark:bg-gray-800 dark:text-gray-300">
                      <span className="sr-only">{t("settings.currentVersion", { version: appVersion })}</span>
                      <span aria-hidden="true">v{appVersion}</span>
                    </span>
                  </div>
                  <p className="mt-1 text-sm leading-5 text-gray-500 dark:text-gray-400">{t("settings.updateDescription")}</p>
                </div>
                <button type="button" onClick={requestUpdateCheck} className="h-10 w-full shrink-0 rounded-xl bg-gray-900 px-4 text-sm font-semibold text-white transition-colors hover:bg-gray-800 dark:bg-gray-100 dark:text-gray-900 dark:hover:bg-gray-200 sm:w-auto">
                  {t("settings.checkNow")}
                </button>
              </div>
            </section>
          </div>
        ) : (
          <>
        {modelUnavailableFailureCount > 0 && (
          <div className="mb-6 flex items-start gap-3 rounded-xl border border-red-300 bg-red-50 px-4 py-3 text-red-900 shadow-sm dark:border-red-800 dark:bg-red-950/40 dark:text-red-200">
            <span className="mt-0.5 text-lg" aria-hidden="true">⚠</span>
            <div className="min-w-0 flex-1">
              <div className="font-semibold">{t("warmup.modelUnavailableTitle")}</div>
              <p className="mt-1 text-sm leading-5 text-red-700 dark:text-red-300">
                {t("warmup.modelUnavailableDescription", {
                  count: modelUnavailableFailureCount,
                })}
              </p>
            </div>
            <button
              type="button"
              onClick={dismissModelUnavailableFailures}
              className="rounded p-1 text-red-500 transition-colors hover:bg-red-100 hover:text-red-800 dark:text-red-400 dark:hover:bg-red-900/50 dark:hover:text-red-100"
              aria-label={t("common.dismiss")}
              data-tooltip={t("common.dismiss")}
            >
              <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true">
                <path d="M6 6l12 12M18 6 6 18" strokeWidth="2" strokeLinecap="round" />
              </svg>
            </button>
          </div>
        )}
        {loading && accounts.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-20">
            <div className="animate-spin h-10 w-10 border-2 border-gray-900 dark:border-gray-100 border-t-transparent rounded-full mb-4"></div>
            <p className="text-gray-500 dark:text-gray-400">{t("accounts.loading")}</p>
          </div>
        ) : error ? (
          <div className="text-center py-20">
            <div className="text-red-600 dark:text-red-300 mb-2">{t("accounts.loadFailed")}</div>
            <p className="text-sm text-gray-500 dark:text-gray-400">{error}</p>
          </div>
        ) : accounts.length === 0 ? (
          <div className="text-center py-20">
            <div className="h-16 w-16 rounded-2xl bg-gray-100 dark:bg-gray-800 flex items-center justify-center mx-auto mb-4">
              <span className="text-3xl">👤</span>
            </div>
            <h2 className="text-xl font-semibold text-gray-900 dark:text-gray-100 mb-2">
              {t("accounts.emptyTitle")}
            </h2>
            <p className="text-gray-500 dark:text-gray-400 mb-6">
              {t("accounts.emptyBody")}
            </p>
            <button
              onClick={() => setIsAddModalOpen(true)}
              className="px-6 py-3 text-sm font-medium rounded-lg bg-gray-900 hover:bg-gray-800 dark:bg-gray-100 dark:hover:bg-gray-200 text-white dark:text-gray-900 transition-colors"
            >
              {t("accounts.add")}
            </button>
          </div>
        ) : (
          <div className="space-y-6">
            {accountLayout === "card" ? (
              <>
                {activeAccount && (
                  <section>
                    <h2 className="mb-3 text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                      {t("accounts.activeHeading")}
                    </h2>
                    {renderAccountManagementCard(activeAccount)}
                  </section>
                )}

                {otherAccounts.length > 0 && (
                  <section>
                    <div className="mb-3 flex items-center justify-between gap-3">
                      <h2 className="text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                        {t("accounts.otherHeading", { count: otherAccounts.length })}
                      </h2>
                      <span className="text-xs text-gray-400 dark:text-gray-500">
                        {t("accounts.showing", { visible: visibleOtherAccounts.length, total: otherAccounts.length })}
                      </span>
                    </div>
                    {accountBrowserToolbar}
                    {visibleOtherAccounts.length > 0 ? (
                      <div className="grid grid-cols-1 items-start gap-4 md:grid-cols-2">
                        {visibleOtherAccounts.map(renderAccountManagementCard)}
                      </div>
                    ) : (
                      <div className="flex flex-col items-center justify-center rounded-2xl border border-gray-200 bg-white px-6 py-14 text-center shadow-sm dark:border-gray-800 dark:bg-gray-900">
                        <svg className="mb-3 h-8 w-8 text-gray-300 dark:text-gray-700" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                          <circle cx="11" cy="11" r="7" />
                          <path d="m20 20-3.5-3.5" strokeLinecap="round" />
                        </svg>
                        <p className="text-sm font-medium text-gray-600 dark:text-gray-300">{t("accounts.noMatches")}</p>
                        <p className="mt-1 text-xs text-gray-400 dark:text-gray-500">{t("accounts.noMatchesHint")}</p>
                      </div>
                    )}
                  </section>
                )}
              </>
            ) : (
              <>
                {activeAccount && (
                  <section>
                    <div className="mb-3 flex items-center justify-between gap-3">
                      <h2 className="text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                        {t("accounts.activeHeading")}
                      </h2>
                    </div>
                    <div className="overflow-visible rounded-2xl border border-emerald-300 bg-white shadow-sm dark:border-emerald-800 dark:bg-gray-900">
                      <AccountRow
                        account={activeAccount}
                        onSwitch={() => { }}
                        onWarmup={() => handleWarmupAccount(activeAccount.id, activeAccount.name)}
                        onRefresh={() => refreshAccountData(activeAccount.id)}
                        onReauthorize={() => setReauthAccountId(activeAccount.id)}
                        onRevalidate={() => refreshSingleUsage(activeAccount.id)}
                        onEnable={() => setAccountDisabled(activeAccount.id, false)}
                        onOpenDetails={() => setSelectedAccountId(activeAccount.id)}
                        switching={switchingId === activeAccount.id}
                        switchDisabled={hasRunningProcesses ?? false}
                        warmingUp={
                          isWarmingAll ||
                          warmingUpId === activeAccount.id ||
                          autoWarmupRunningIds.has(activeAccount.id)
                        }
                        masked={maskedAccounts.has(activeAccount.id)}
                        resetCredits={resetCreditsByAccount[activeAccount.id] ?? null}
                      />
                    </div>
                  </section>
                )}

                {otherAccounts.length > 0 && (
                  <section>
                    <div className="mb-3 flex items-center justify-between gap-3">
                      <h2 className="text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                        {t("accounts.otherHeading", { count: otherAccounts.length })}
                      </h2>
                      <span className="text-xs text-gray-400 dark:text-gray-500">
                        {t("accounts.showing", { visible: visibleOtherAccounts.length, total: otherAccounts.length })}
                      </span>
                    </div>
                    {accountBrowserToolbar}
                    <div className="overflow-visible rounded-2xl border border-gray-200 bg-white shadow-sm dark:border-gray-800 dark:bg-gray-900">
                      {visibleOtherAccounts.length > 0 ? visibleOtherAccounts.map((account) => (
                        <AccountRow
                          key={account.id}
                          account={account}
                          onSwitch={() => handleSwitch(account.id)}
                          onWarmup={() => handleWarmupAccount(account.id, account.name)}
                          onRefresh={() => refreshAccountData(account.id)}
                          onReauthorize={() => setReauthAccountId(account.id)}
                          onRevalidate={() => refreshSingleUsage(account.id)}
                          onEnable={() => setAccountDisabled(account.id, false)}
                          onOpenDetails={() => setSelectedAccountId(account.id)}
                          switching={switchingId === account.id}
                          switchDisabled={hasRunningProcesses ?? false}
                          warmingUp={
                            isWarmingAll ||
                            warmingUpId === account.id ||
                            autoWarmupRunningIds.has(account.id)
                          }
                          masked={maskedAccounts.has(account.id)}
                          resetCredits={resetCreditsByAccount[account.id] ?? null}
                        />
                      )) : (
                        <div className="flex flex-col items-center justify-center px-6 py-14 text-center">
                          <svg className="mb-3 h-8 w-8 text-gray-300 dark:text-gray-700" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                            <circle cx="11" cy="11" r="7" />
                            <path d="m20 20-3.5-3.5" strokeLinecap="round" />
                          </svg>
                          <p className="text-sm font-medium text-gray-600 dark:text-gray-300">{t("accounts.noMatches")}</p>
                          <p className="mt-1 text-xs text-gray-400 dark:text-gray-500">{t("accounts.noMatchesHint")}</p>
                        </div>
                      )}
                    </div>
                  </section>
                )}
              </>
            )}
          </div>
        )}
          </>
        )}
      </main>

      {currentPage === "accounts" && accountLayout === "list" && selectedAccount && (
        <div className="fixed inset-0 z-45 flex justify-end" role="dialog" aria-modal="true" aria-labelledby="account-details-title">
          <button
            type="button"
            className="absolute inset-0 bg-gray-950/35 backdrop-blur-[1px]"
            onClick={() => setSelectedAccountId(null)}
            aria-label={t("common.close")}
          />
          <aside className="relative flex h-full w-full max-w-xl flex-col border-l border-gray-200 bg-gray-50 shadow-2xl dark:border-gray-800 dark:bg-gray-950">
            <div className="sticky top-0 z-10 flex h-16 shrink-0 items-center justify-between border-b border-gray-200 bg-white px-5 dark:border-gray-800 dark:bg-gray-900">
              <div className="min-w-0">
                <div id="account-details-title" className="text-sm font-semibold text-gray-900 dark:text-gray-100">
                  {t("accounts.details")}
                </div>
                <div className={`mt-0.5 truncate text-xs text-gray-500 dark:text-gray-400 ${maskedAccounts.has(selectedAccount.id) ? "select-none blur-sm" : ""}`}>
                  {selectedAccount.name}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedAccountId(null)}
                className="flex h-9 w-9 items-center justify-center rounded-lg bg-gray-100 text-gray-500 transition-colors hover:bg-gray-200 hover:text-gray-900 dark:bg-gray-800 dark:text-gray-400 dark:hover:bg-gray-700 dark:hover:text-gray-100"
                aria-label={t("common.close")}
                data-tooltip={t("common.close")}
              >
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                  <path d="M6 6l12 12M18 6 6 18" strokeLinecap="round" />
                </svg>
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-4">
              <AccountCard
                account={selectedAccount}
                onSwitch={() => {
                  if (!selectedAccount.is_active) void handleSwitch(selectedAccount.id);
                }}
                onWarmup={() => handleWarmupAccount(selectedAccount.id, selectedAccount.name)}
                onDelete={() => handleDelete(selectedAccount.id)}
                onRefresh={() => refreshAccountData(selectedAccount.id)}
                onReauthorize={() => setReauthAccountId(selectedAccount.id)}
                onReportDeactivation={() => setDeactivationReportAccountId(selectedAccount.id)}
                onRevalidate={() => refreshSingleUsage(selectedAccount.id)}
                onRename={(newName) => renameAccount(selectedAccount.id, newName)}
                onToggleDisabled={() => setAccountDisabled(selectedAccount.id, !selectedAccount.disabled)}
                onEditApiConfig={() => void openApiConfig(selectedAccount)}
                switching={switchingId === selectedAccount.id}
                switchDisabled={hasRunningProcesses ?? false}
                warmingUp={
                  isWarmingAll ||
                  warmingUpId === selectedAccount.id ||
                  autoWarmupRunningIds.has(selectedAccount.id)
                }
                masked={maskedAccounts.has(selectedAccount.id)}
                onToggleMask={() => toggleMask(selectedAccount.id)}
                autoWarmupEnabled={
                  autoWarmupAllEnabled || autoWarmupAccountIds.has(selectedAccount.id)
                }
                autoWarmupManagedByAll={autoWarmupAllEnabled}
                autoWarmupLabel={getAutoWarmupLabel(
                  selectedAccount.usage,
                  autoWarmupAllEnabled || autoWarmupAccountIds.has(selectedAccount.id),
                  autoWarmupRunningIds.has(selectedAccount.id)
                )}
                onToggleAutoWarmup={() => toggleAutoWarmupAccount(selectedAccount.id)}
                warmupFailure={warmupFailures[selectedAccount.id]}
                onDismissWarmupFailure={() => dismissWarmupFailure(selectedAccount.id)}
                resetCredits={resetCreditsByAccount[selectedAccount.id] ?? null}
                onResetCreditsLoaded={storeResetCredits}
                statsDefaultOpen={false}
              />
            </div>
          </aside>
        </div>
      )}

      {/* Refresh Success Toast */}
      {refreshSuccess && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 px-4 py-3 bg-green-600 text-white rounded-lg shadow-lg text-sm flex items-center gap-2">
          <span>✓</span> {t("accounts.refreshSuccess")}
        </div>
      )}

      {/* Warm-up Toast */}
      {warmupToast && (
        <div
          className={`fixed bottom-20 left-1/2 z-50 flex max-w-[min(42rem,calc(100vw-2rem))] -translate-x-1/2 items-start gap-3 rounded-lg px-4 py-3 text-sm shadow-xl ${
            warmupToast.isError
              ? "bg-red-600 text-white"
              : "bg-amber-100 text-amber-900 border border-amber-300 dark:bg-amber-900/30 dark:text-amber-200 dark:border-amber-700"
          }`}
        >
          <span className="min-w-0 wrap-break-word">{warmupToast.message}</span>
          <button
            type="button"
            onClick={dismissWarmupToast}
            className={`shrink-0 rounded p-0.5 transition-colors ${
              warmupToast.isError
                ? "text-red-100 hover:bg-red-500 hover:text-white"
                : "text-amber-700 hover:bg-amber-200 dark:text-amber-300 dark:hover:bg-amber-800/60"
            }`}
            aria-label={t("common.dismiss")}
            data-tooltip={t("common.dismiss")}
          >
            <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true">
              <path d="M6 6l12 12M18 6 6 18" strokeWidth="2" strokeLinecap="round" />
            </svg>
          </button>
        </div>
      )}

      {/* Delete Confirmation Dialog */}
      {deleteConfirmId && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40"
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-account-title"
        >
          <div className="mx-4 w-full max-w-md rounded-2xl border border-gray-200 bg-white shadow-xl dark:border-gray-700 dark:bg-gray-900">
            <div className="border-b border-gray-100 p-5 dark:border-gray-800">
              <h2
                id="delete-account-title"
                className="text-lg font-semibold text-gray-900 dark:text-gray-100"
              >
                {t("accounts.deleteTitle")}
              </h2>
            </div>
            <div className="space-y-3 p-5">
              <p className="text-sm text-gray-600 dark:text-gray-300">
                {t("accounts.deleteBody", {
                  name: deleteConfirmAccount?.name ?? t("accounts.unknownAccount"),
                })}
              </p>
              {deleteConfirmAccount?.is_active && (
                <p className="text-sm text-amber-700 dark:text-amber-300">
                  {t("accounts.deleteActiveWarning")}
                </p>
              )}
              <p className="text-sm text-red-600 dark:text-red-300">
                {t("accounts.deleteIrreversible")}
              </p>
              {deleteAccountError && (
                <div
                  className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-800 dark:bg-red-950/40 dark:text-red-200"
                  role="alert"
                >
                  {t("accounts.deleteFailed", { error: deleteAccountError })}
                </div>
              )}
            </div>
            <div className="flex justify-end gap-3 border-t border-gray-100 p-5 dark:border-gray-800">
              <button
                type="button"
                onClick={() => {
                  setDeleteConfirmId(null);
                  setDeleteAccountError(null);
                }}
                disabled={isDeletingAccount}
                className="rounded-lg bg-gray-100 px-4 py-2.5 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-200 disabled:opacity-50 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
                autoFocus
              >
                {t("common.cancel")}
              </button>
              <button
                type="button"
                onClick={() => void handleDeleteConfirm()}
                disabled={isDeletingAccount}
                className="rounded-lg bg-red-600 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {isDeletingAccount
                  ? t("accounts.deleting")
                  : t("accounts.deleteAction")}
              </button>
            </div>
          </div>
        </div>
      )}

      {forceCloseConfirmOpen && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50">
          <div className="flex max-h-[90vh] w-full max-w-md flex-col overflow-hidden rounded-2xl border border-gray-200 bg-white shadow-xl mx-4 dark:border-gray-700 dark:bg-gray-900">
            <div className="p-5 border-b border-gray-100 dark:border-gray-800">
              <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">
                {t("forceClose.title")}
              </h2>
            </div>
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-5">
              <p className="text-sm text-gray-600 dark:text-gray-300">
                {t("forceClose.body", { count: processInfo?.count ?? 0 })}
              </p>
              {codexCloseBehavior === "ask" ? (
                <div className="space-y-2 rounded-xl border border-gray-200 bg-gray-50 p-3 dark:border-gray-700 dark:bg-gray-800/70">
                  <label className="flex cursor-pointer items-start gap-3 text-sm text-gray-700 dark:text-gray-200">
                    <input
                      type="radio"
                      name="codex-close-method"
                      checked={!forceCloseSelected}
                      onChange={() => setForceCloseSelected(false)}
                      disabled={isForceClosingCodex || switchingId !== null}
                      className="mt-0.5 accent-amber-600"
                    />
                    <span>
                      <span className="block font-medium">{t("forceClose.graceful")}</span>
                      <span className="mt-0.5 block text-xs text-gray-500 dark:text-gray-400">
                        {t("forceClose.gracefulDescription")}
                      </span>
                    </span>
                  </label>
                  <label className="flex cursor-pointer items-start gap-3 text-sm text-gray-700 dark:text-gray-200">
                    <input
                      type="radio"
                      name="codex-close-method"
                      checked={forceCloseSelected}
                      onChange={() => setForceCloseSelected(true)}
                      disabled={isForceClosingCodex || switchingId !== null}
                      className="mt-0.5 accent-red-600"
                    />
                    <span>
                      <span className="block font-medium">{t("forceClose.force")}</span>
                      <span className="mt-0.5 block text-xs text-gray-500 dark:text-gray-400">
                        {t("forceClose.forceDescription")}
                      </span>
                    </span>
                  </label>
                </div>
              ) : (
                <p className="rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-500 dark:border-gray-700 dark:bg-gray-800/70 dark:text-gray-400">
                  {t(
                    codexCloseBehavior === "force"
                      ? "forceClose.configuredForce"
                      : "forceClose.configuredGraceful",
                  )}
                </p>
              )}
              {isCheckingCodexReopen ? (
                <p className="rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-500 dark:border-gray-700 dark:bg-gray-800/70 dark:text-gray-400">
                  {t("forceClose.reopenChecking")}
                </p>
              ) : codexReopenInfo?.supported && codexReopenInfo.desktop_count > 0 ? (
                codexReopenBehavior === "ask" ? (
                  <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-gray-200 bg-gray-50 p-3 text-sm text-gray-700 dark:border-gray-700 dark:bg-gray-800/70 dark:text-gray-200">
                    <input
                      type="checkbox"
                      checked={reopenCodexSelected}
                      onChange={(event) => setReopenCodexSelected(event.target.checked)}
                      disabled={isForceClosingCodex || switchingId !== null}
                      className="mt-0.5 h-4 w-4 accent-emerald-600"
                    />
                    <span>
                      <span className="block font-medium">{t("forceClose.reopen")}</span>
                      <span className="mt-0.5 block text-xs text-gray-500 dark:text-gray-400">
                        {t("forceClose.reopenDescription")}
                      </span>
                    </span>
                  </label>
                ) : (
                  <p className="rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-500 dark:border-gray-700 dark:bg-gray-800/70 dark:text-gray-400">
                    {t(
                      codexReopenBehavior === "always"
                        ? "forceClose.configuredReopen"
                        : "forceClose.configuredKeepClosed",
                    )}
                  </p>
                )
              ) : (
                <p className="rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-500 dark:border-gray-700 dark:bg-gray-800/70 dark:text-gray-400">
                  {t("forceClose.reopenUnavailable")}
                </p>
              )}
              {pendingTraySwitchAccount && (
                <p className="text-sm text-gray-600 dark:text-gray-300">
                  {t("forceClose.thenSwitch", { name: pendingTraySwitchAccount.name })}
                </p>
              )}
              {forceCloseSelected && (
                <p className="text-sm text-red-600 dark:text-red-300">
                  {t("forceClose.warning")}
                </p>
              )}
            </div>
            <div className="flex justify-end gap-3 p-5 border-t border-gray-100 dark:border-gray-800">
              <button
                onClick={() => {
                  updatePendingTraySwitch(null);
                  setForceCloseConfirmOpen(false);
                }}
                disabled={isForceClosingCodex || switchingId !== null || isCheckingCodexReopen}
                className="px-4 py-2.5 text-sm font-medium rounded-lg bg-gray-100 hover:bg-gray-200 dark:bg-gray-800 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-200 transition-colors disabled:opacity-50"
              >
                {t("common.cancel")}
              </button>
              <button
                onClick={() => {
                  void handleForceCloseConfirm();
                }}
                disabled={isForceClosingCodex || switchingId !== null || isCheckingCodexReopen}
                className={`px-4 py-2.5 text-sm font-medium rounded-lg text-white transition-colors disabled:opacity-50 ${
                  forceCloseSelected
                    ? "bg-red-600 hover:bg-red-700"
                    : "bg-amber-600 hover:bg-amber-700"
                }`}
              >
                {isForceClosingCodex
                  ? t(forceCloseSelected ? "forceClose.forceClosing" : "forceClose.closing")
                  : closeConfirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}

      {closeBehaviorPromptOpen && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50">
          <div className="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-2xl w-full max-w-md mx-4 shadow-xl">
            <div className="p-5 border-b border-gray-100 dark:border-gray-800">
              <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">
                {t("closeBehavior.title")}
              </h2>
            </div>
            <div className="p-5 space-y-4">
              <p className="text-sm text-gray-600 dark:text-gray-300">
                {t("closeBehavior.body")}
              </p>
              <p className="text-sm text-gray-600 dark:text-gray-300">
                {t("closeBehavior.changeLater")}
              </p>
              <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-200">
                <input
                  type="checkbox"
                  checked={closeBehaviorDontAskAgain}
                  onChange={(event) => setCloseBehaviorDontAskAgain(event.target.checked)}
                  className="h-4 w-4 accent-gray-900 dark:accent-gray-100"
                />
                <span>{t("closeBehavior.dontAsk")}</span>
              </label>
            </div>
            <div className="flex flex-col gap-2 p-5 border-t border-gray-100 dark:border-gray-800 sm:flex-row sm:justify-end">
              <button
                onClick={() => setCloseBehaviorPromptOpen(false)}
                disabled={isCompletingCloseBehavior}
                className="px-4 py-2.5 text-sm font-medium rounded-lg bg-gray-100 hover:bg-gray-200 dark:bg-gray-800 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-200 transition-colors disabled:opacity-50"
              >
                {t("common.cancel")}
              </button>
              <button
                onClick={() => void handleCloseBehaviorChoice("show_in_dock")}
                disabled={isCompletingCloseBehavior}
                className="px-4 py-2.5 text-sm font-medium rounded-lg bg-gray-100 hover:bg-gray-200 dark:bg-gray-800 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-200 transition-colors disabled:opacity-50"
              >
                {t("closeBehavior.keepDock")}
              </button>
              <button
                onClick={() => void handleCloseBehaviorChoice("menu_bar_only")}
                disabled={isCompletingCloseBehavior}
                className="px-4 py-2.5 text-sm font-medium rounded-lg bg-gray-900 hover:bg-gray-800 dark:bg-gray-100 dark:hover:bg-gray-200 text-white dark:text-gray-900 transition-colors disabled:opacity-50"
              >
                {t("closeBehavior.menuBarOnly")}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Add Account Modal */}
      <AddAccountModal
        isOpen={isAddModalOpen}
        onClose={() => setIsAddModalOpen(false)}
        onImportFile={importFromFile}
        onAddApi={addApiAccount}
        onStartOAuth={startOAuthLogin}
        onCompleteOAuth={completeOAuthLogin}
        onCancelOAuth={cancelOAuthLogin}
      />

      <ReauthAccountModal
        account={reauthAccount}
        onClose={() => setReauthAccountId(null)}
        onStart={startOAuthLogin}
        onComplete={(accountId) => completeOAuthLogin(accountId)}
        onValidate={(accountId) => refreshSingleUsage(accountId)}
        onReportPageError={reportOAuthPageError}
        onCancel={cancelOAuthLogin}
      />

      <DeactivationReportModal
        account={deactivationReportAccount}
        onClose={() => setDeactivationReportAccountId(null)}
        onReport={reportAccountDeactivationEmail}
      />

      {apiConfigAccount && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50">
          <div className="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-2xl w-full max-w-2xl mx-4 shadow-xl">
            <div className="flex items-center justify-between p-5 border-b border-gray-100 dark:border-gray-800">
              <div>
                <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">{t("apiConfig.title")}</h2>
                <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">{apiConfigAccount.name}</p>
              </div>
              <button onClick={closeApiConfig} disabled={isSavingApiConfig} className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 disabled:opacity-50">✕</button>
            </div>
            <div className="p-5 space-y-3">
              <p className="text-sm text-gray-500 dark:text-gray-400">{t("apiConfig.description")}</p>
              <textarea
                value={apiConfigText}
                onChange={(event) => setApiConfigText(event.target.value)}
                disabled={isLoadingApiConfig || isSavingApiConfig}
                placeholder={t("apiConfig.placeholder")}
                spellCheck={false}
                className="w-full h-72 font-mono text-sm p-3 bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-1 focus:ring-gray-400"
              />
              {isLoadingApiConfig && <p className="text-xs text-gray-500 dark:text-gray-400">{t("apiConfig.loading")}</p>}
              {hasLoadedApiConfig && apiConfigAccount.has_codex_config && !apiConfigText && (
                <p className="text-xs text-amber-700 dark:text-amber-300">{t("apiConfig.existingWarning")}</p>
              )}
              {apiConfigError && <p className="text-sm text-red-600 dark:text-red-300">{apiConfigError}</p>}
            </div>
            <div className="flex gap-3 p-5 border-t border-gray-100 dark:border-gray-800">
              <button onClick={closeApiConfig} disabled={isSavingApiConfig} className="flex-1 px-4 py-2.5 text-sm font-medium rounded-lg bg-gray-100 hover:bg-gray-200 dark:bg-gray-800 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-200 disabled:opacity-50">{t("common.cancel")}</button>
              <button onClick={() => void saveApiConfig()} disabled={isLoadingApiConfig || !hasLoadedApiConfig || isSavingApiConfig} className="flex-1 px-4 py-2.5 text-sm font-medium rounded-lg bg-gray-900 hover:bg-gray-800 dark:bg-gray-100 dark:hover:bg-gray-200 text-white dark:text-gray-900 disabled:opacity-50">{isSavingApiConfig ? t("common.saving") : t("common.save")}</button>
            </div>
          </div>
        </div>
      )}

      {/* Import/Export Config Modal */}
      {isConfigModalOpen && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50">
          <div className="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-2xl w-full max-w-2xl mx-4 shadow-xl">
            <div className="flex items-center justify-between p-5 border-b border-gray-100 dark:border-gray-800">
              <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">
                {configModalMode === "slim_export" ? t("backup.exportSlim") : t("backup.importSlim")}
              </h2>
              <button
                onClick={closeConfigModal}
                disabled={isExportingSlim || isImportingSlim}
                className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 transition-colors disabled:opacity-50"
              >
                ✕
              </button>
            </div>
            <div className="p-5 space-y-4">
              {configModalMode === "slim_import" ? (
                <p className="text-sm text-amber-700 dark:text-amber-200 bg-amber-50 dark:bg-amber-900/30 border border-amber-200 dark:border-amber-700 rounded-lg px-3 py-2">
                  {t("backup.keepExisting")}
                </p>
              ) : (
                <p className="text-sm text-gray-500 dark:text-gray-400">
                  {t("backup.secretWarning")}
                </p>
              )}
              <textarea
                value={configPayload}
                onChange={(e) => setConfigPayload(e.target.value)}
                readOnly={configModalMode === "slim_export"}
                disabled={isExportingSlim || isImportingSlim}
                placeholder={
                  configModalMode === "slim_export"
                    ? isExportingSlim
                      ? t("backup.generating")
                      : t("backup.exportPlaceholder")
                    : t("backup.importPlaceholder")
                }
                className="w-full h-48 px-4 py-3 bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg text-sm text-gray-800 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 focus:outline-none focus:border-gray-400 dark:focus:border-gray-500 focus:ring-1 focus:ring-gray-400 dark:focus:ring-gray-500 font-mono"
              />
              {configModalError && (
                <div className="p-3 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-700 rounded-lg text-red-600 dark:text-red-300 text-sm">
                  {configModalError}
                </div>
              )}
            </div>
            <div className="flex gap-3 p-5 border-t border-gray-100 dark:border-gray-800">
              <button
                onClick={closeConfigModal}
                disabled={isExportingSlim || isImportingSlim}
                className="px-4 py-2.5 text-sm font-medium rounded-lg bg-gray-100 hover:bg-gray-200 dark:bg-gray-800 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-200 transition-colors disabled:opacity-50"
              >
                {t("common.close")}
              </button>
              {configModalMode === "slim_export" ? (
                <button
                  onClick={async () => {
                    if (!configPayload) return;
                    try {
                      await navigator.clipboard.writeText(configPayload);
                      setConfigCopied(true);
                      setTimeout(() => setConfigCopied(false), 1500);
                    } catch {
                      setConfigModalError(t("backup.clipboardUnavailable"));
                    }
                  }}
                  disabled={!configPayload || isExportingSlim}
                  className="px-4 py-2.5 text-sm font-medium rounded-lg bg-gray-900 hover:bg-gray-800 dark:bg-gray-100 dark:hover:bg-gray-200 text-white dark:text-gray-900 transition-colors disabled:opacity-50"
                >
                  {configCopied ? t("common.copied") : t("backup.copyString")}
                </button>
              ) : (
                <button
                  onClick={handleImportSlimText}
                  disabled={isImportingSlim}
                  className="px-4 py-2.5 text-sm font-medium rounded-lg bg-gray-900 hover:bg-gray-800 dark:bg-gray-100 dark:hover:bg-gray-200 text-white dark:text-gray-900 transition-colors disabled:opacity-50"
                >
                  {isImportingSlim ? t("backup.importing") : t("backup.importMissing")}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
      <UpdateChecker />

    </div>
  );
}

export default App;
