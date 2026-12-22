export function logSyncEvent(outcome, details = {}) {
    console.log(JSON.stringify({
        timestamp: new Date().toISOString(),
        outcome,
        ...details
    }));
}