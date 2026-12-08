# Telegram Single-screen: implementation plan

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

## Proposed implementation boundaries

### 1. Chat message lifecycle
- Introduce an explicit helper for rendering/updating the main screen (edit current screen message; send only if no editable screen exists).
- Keep exactly one current interface message ID in the existing reply-message tracking; do not add a schema field.
- Separate cleanup operations: screen/navigation cleanup may remove obsolete interface/reply messages; notification cleanup may remove only notification messages; rendering or navigating the screen must preserve notification IDs.
- Keep the existing notification sending API and notificationIds tracking.
- If Telegram refuses an edit, use a safe fallback without creating persistent duplicates.
- Do not delete user messages in groups; preserve the current private-chat-only deletion guard.

### 2. Main screen and navigation
- /start for a linked user renders the main screen.
- Main screen uses creditsService.summary(userId) for actual values, never duplicated financial calculations.
- Main screen buttons: My debts, Payments this month, Early repayment.
- All navigation callbacks edit the same message and have Back/Home paths.
- Callback payloads must be short (Telegram callback_data limit) and validated server-side.
- Every callback must resolve the linked user from the Telegram chat and verify ownership of referenced credits/installments.
- Old/unknown callback payloads should answer the callback query and return the user to the main screen without a new stack of messages.

### 3. Debts screen
- Reuse creditsService.list(userId).
- Display active debts and balances.
- Do not calculate or modify balances in the Telegram layer.
- Any detail view must be read-only unless it invokes an existing authorized service.

### 4. Current-month payments screen
- Query open installments whose due date is within the current UTC calendar month (finance services use UTC date helpers).
- Include PENDING and PARTIALLY_PAID; show only the remaining amount for partially paid rows.
- Preserve grace-period rules: grace replenishment is not a monthly obligation. If shown for visibility, label it separately and do not include it in monthly obligations/free money.
- Exclude fully paid installments.
- Reuse paymentsService.payInstallment() for payment writes and preserve its idempotency/concurrency protection.
- After payment, refresh the same screen and dashboard values.

### 5. Early repayment
- Reuse paymentsService.earlyRepayment(); do not reproduce the finance calculation in Telegram.
- Respect existing exclusions: closed credits, private loans, credit cards, and microloans are not eligible under current service rules.
- Require explicit confirmation before writing.
- Show a clear result and refresh the same screen.
- Important constraint: TelegramChatState has no durable pending-form/conversation-state field. An arbitrary amount-entry flow cannot safely depend on process memory (Render restarts / multiple instances), and migrations are explicitly out of scope. Do not ship an in-memory-only pending amount state.
- Approved migration-free amount flow: offer quick amount buttons in increments of 1,000, bounded by the selected credit's current outstanding balance. Encode and validate the selected amount in the callback; re-read the credit and balance before confirmation, verify ownership and eligibility, then require a separate explicit confirmation callback before invoking `paymentsService.earlyRepayment()`.
- Do not offer arbitrary amount entry or store pending amount in process memory. If the remaining balance is below 1,000, no quick amount is available; show an explanatory message rather than inventing a non-multiple amount.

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

## Verification required before merge
- npm run build in server.
- Existing npm run test:finance.
- Add Telegram unit tests for message lifecycle, separate notifications, current-month filtering, stale callbacks, ownership checks, duplicate payment callbacks, and early-repayment eligibility/confirmation.
- Manual staging test with a linked Telegram account, including notification arrival while the main screen is open.
- Independent QA of the full navigation path and financial invariants.
- Do not mark this work complete until these checks have actually run.
