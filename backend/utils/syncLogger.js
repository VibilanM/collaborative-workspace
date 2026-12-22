export function logSyncEvent(outcome, details = {}) {
    console.log(JSON.stringify({
        timestampt: new Date().toISOString(),
        outcome,
        ...details
    }));
}