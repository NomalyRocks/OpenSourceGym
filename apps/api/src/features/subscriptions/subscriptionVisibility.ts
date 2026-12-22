/** The cancellation plan is durable; its target is no longer a live period. */
export const visibleSubscriptionFilter = { cancellation: { $exists: false } };
export const pendingCancellationFilter = { cancellation: { $exists: true } };
