import { AlertTriangle, CheckCircle2 } from "lucide-react";
import { ALERT, FONT_BODY, GOLD, GREEN_DEEP } from "../theme/tokens";
import type { AccountingPeriod } from "../types";

interface AccountingPeriodDateNoticeProps {
  period: AccountingPeriod | null;
  showOpen?: boolean;
}

export default function AccountingPeriodDateNotice({
  period,
  showOpen = false,
}: AccountingPeriodDateNoticeProps) {
  if (!period) return null;

  const status = String(period.status).toLowerCase();
  const name = period.name || period.period || "This accounting period";
  if (status === "open" && !showOpen) return null;

  const isOpen = status === "open";
  const isClosed = status === "closed";
  const color = isOpen ? GREEN_DEEP : isClosed ? ALERT : GOLD || ALERT;
  const message = isOpen
    ? "is open for posting."
    : isClosed
      ? "is closed. Transactions cannot be posted to this period."
      : status === "future" || status === "not_open"
        ? "is not open for posting yet. Periods open automatically on their start date. If that date has passed, refresh the period list or contact an administrator."
        : "is not available for posting. Contact an administrator.";

  return (
    <div
      role="status"
      style={{
        display: "flex",
        alignItems: "flex-start",
        gap: 6,
        marginTop: 6,
        padding: "8px 12px",
        borderRadius: 8,
        background: isOpen ? "var(--success-bg)" : "var(--alert-bg)",
        border: `1px dashed ${color}`,
        color: isOpen ? GREEN_DEEP : color,
        fontSize: 12,
        fontFamily: FONT_BODY,
      }}
    >
      {isOpen ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
      <span>
        <b>{name}</b> {status.toUpperCase()}: {message}
      </span>
    </div>
  );
}
