// Replaced in the dispatch change; orders only need these two entry points.
export async function publishDispatch(_orderId: string, _delaySeconds = 0): Promise<void> {}
export async function kickWaitingOrders(): Promise<void> {}
