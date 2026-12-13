# Telegram Single-screen: implementation and verification

## Product decisions
- Navigation mode: single — one persistent bot interface message is edited in place.
- Main screen displays total outstanding debt / dashboard progress, current-calendar-month payments, and an entry point to early repayment.
- Notifications mode: separate — notifications are separate messages and must never replace, edit, or be deleted as a side effect of rendering or navigating the main screen. Replacing an older notification with a newer notification remains allowed through the existing notification lifecycle.
- No deployment and no database migrations are part of this work.
- Early-repayment quick amounts are fixed increments of 1,000 currency units; show only amounts not exceeding the selected credit's current outstanding balance. No free-form amount entry and no pending amount stored in process memory.
- Preserve all existing financial business rules.

## Repository findings (main)

Telegram is implemented in server/src/modules/telegram and uses a custom Telegram Bot API client over Node HTTP(S), an Express webhook, Prisma, and the existing credit/payment services.

Relevant files:
- telegram.service.ts: /start, /status, /debts, /payments, callbacks, payment confirmation.
- telegram.chat.ts: tracks messageIds and notificationIds in TelegramChatState, supports edit-or-send and cleanup.
- telegram.api.ts: send/edit/delete message and callback query methods.
- telegram.notify.ts: sends notifications as kind notification.
- credits.service.ts: summary(userId) and list(userId).
- payments.service.ts: payInstallment and earlyRepayment.

The current paymentsMessage() selects five next open installments without restricting them to the current month. The existing summary already calculates current-month obligations, excludes grace replenishment from monthly obligations, and calculates free money as income minus monthly obligations.

The current clearBotChat() deletes both reply messages and notification messages. This conflicts with the confirmed separate lifecycle and must be corrected before navigation is switched to the single-screen model.

## Implemented on the feature branch

### 1. Chat message lifecycle
- Implemented `renderMainScreen()` to edit the tracked interface message and fall back to send when editing is unavailable.
- Keep the current interface ID in the existing `messageIds`; no schema change.
- `renderMainScreen()` and `clearBotChat()` preserve `notificationIds`; notification cleanup remains isolated in `clearBotNotifications()`.
- Existing notification sending API and notification tracking are unchanged.
- User-message deletion remains private-chat-only.

### 2. Main screen and navigation
- Implemented `/start` dashboard using `creditsService.summary(userId)`.
- Main screen buttons: debts, current-month payments, early repayment.
- Navigation callbacks edit the same tracked message; screen-specific views provide Home/back navigation.
- Callback inputs are parsed and validated; credit/payment lookups are scoped to the linked user.
- Unknown callbacks return to the dashboard.

### 3. Debts screen
- Reuse creditsService.list(userId).
- Display active debts and balances.
- Do not calculate or modify balances in the Telegram layer.
- Any detail view must be read-only unless it invokes an existing authorized service.

### 4. Current-month payments screen
- Implemented UTC month range filtering, including `PENDING` and `PARTIALLY_PAID` only.
- Partially paid rows show only the remaining amount.
- Grace replenishment is shown in a separate informational section and is not exposed as a monthly-obligation payment action.
- Fully paid and out-of-month installments are excluded.
- Existing `paymentsService.payInstallment()` remains the write path.

### 5. Early repayment
- Implemented strategy selection: avalanche (highest rate first) or snowball (smallest balance first), then credit selection, fixed quick amounts in 1,000-unit increments, and a separate confirmation screen.
- Presets are bounded by the current outstanding balance; no amount input or in-memory pending state is used.
- Credit ownership, active status, supported type, amount step, and current balance are revalidated before the write.
- `paymentsService.earlyRepayment()` remains the only financial write path; its existing business rules, schedule/history writes, and idempotency are retained.

## Non-goals
- No changes to credit/payment business rules.
- No changes to the PWA or public API contracts.
- No schema changes or migrations.
- No webhook reconfiguration, deployment, or production bot actions.
- No refactor of unrelated Telegram linking or notification scheduling.

## Acceptance criteria
1. A linked user opening /start sees the live dashboard and three agreed navigation entries.
2. Navigating among dashboard/debts/monthly payments/early-repayment screens edits one interface message rather than accumulating bot messages.
3. A notification sent while the user is navigating remains a separate message and is not deleted by screen rendering or navigation.
4. A new notification may replace the previous notification, but must not touch the interface message.
5. The payments screen shows only current-calendar-month open installments; partial payments show only the remaining amount.
6. Grace replenishment is not added to monthly obligations or free money.
7. Payment confirmation uses the existing payment service and does not create duplicate financial events on repeated callbacks.
8. Early repayment offers only 1,000-unit increments not exceeding the current balance, and cannot be committed for unsupported credit types or without explicit confirmation.
9. Stale/invalid callbacks do not mutate financial data.
10. No Prisma schema or migration files are changed.

## Verification status

Implemented code is committed to this feature branch. No schema or migration files were changed. Build, finance tests, Telegram integration tests, staging test, and independent QA have **not yet been run** in this environment. A PR/CI run is required before merge or deployment.

## Verification required before merge
- npm run build in server.
- Existing npm run test:finance.
- Add Telegram unit tests for message lifecycle, separate notifications, current-month filtering, stale callbacks, ownership checks, duplicate payment callbacks, and early-repayment eligibility/confirmation.
- Manual staging test with a linked Telegram account, including notification arrival while the main screen is open.
- Independent QA of the full navigation path and financial invariants.
- Do not mark this work complete until these checks have actually run.
