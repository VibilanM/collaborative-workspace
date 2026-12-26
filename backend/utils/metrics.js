const WINDOW_MS = 60_000
const startedAt = Date.now();

const state = {
    activeConnections: 0,
    totalConnections: 0,
    authFailures: 0,
    unauthorizedRoomJoins: 0,
    eventsAccepted: 0,
    eventsDuplicate: 0,
    eventsRejected: 0,
    cursorMoves: 0,
    errorsTotal: 0,
    errorsByReason: new Map(),
    eventTimeStamps: []
};

function pruneOldTimestamps(now) {
    const cutoff = now - WINDOW_MS;
    while (state.eventTimeStamps.length > 0 && state.eventTimeStamps[0] < cutoff) {
        state.eventTimeStamps.shift();
    }
}

function recordEventTimestamp() {
    const now = Date.now();
    state.eventTimeStamps.push(now);
    pruneOldTimestamps(now);
}

export const metrics = {
    connectionOpened() {
        state.activeConnections += 1;
        state.totalConnections += 1;
    },

    connectionClosed() {
        state.activeConnections = Math.max(0, state.activeConnections - 1);
    },

    authFailed() {
        state.authFailures += 1;
    },

    unauthorizedRoomJoin() {
        state.unauthorizedRoomJoins += 1;
    },

    recordEvent(outcome) {
        recordEventTimestamp();
        if (outcome === "accepted") {
            state.eventsAccepted += 1;
        }
        else if (outcome === "duplicate") {
            state.eventsDuplicate += 1;
        }
        else if (outcome === "rejected") {
            state.eventsRejected += 1;
        }
        else if (outcome === "cursor") {
            state.cursorMoves += 1;
        }
    },

    recordError(reason = "unknown") {
        state.errorsTotal += 1;
        const key = String(reason).slice(0, 100);
        state.errorsByReason.set(key, (state.errorsByReason.get(key) ?? 0) + 1)
    },

    getSnapshot() {
        pruneOldTimestamps(Date.now());
        const eventsPerMinute = state.eventTimeStamps.length;

        return {
            uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
            activeConnections: state.activeConnections,
            totalConnections: state.totalConnections,
            authFailures: state.authFailures,
            unauthorizedRoomJoins: state.unauthorizedRoomJoins,
            eventsAccepted: state.eventsAccepted,
            eventsDuplicate: state.eventsDuplicate,
            eventsRejected: state.eventsRejected,
            cursorMoves: state.cursorMoves,
            errorsTotal: state.errorsTotal,
            eventsPerMinute,
            eventsPerSecond: Number((eventsPerMinute / 60).toFixed(2)),
            errorsByReason: Object.fromEntries(state.errorsByReason)
        };
    },

    reset() {
        state.activeConnections = 0;
        state.totalConnections = 0;
        state.authFailures = 0;
        state.unauthorizedRoomJoins = 0;
        state.eventsAccepted = 0;
        state.eventsDuplicate = 0;
        state.eventsRejected = 0;
        state.cursorMoves = 0;
        state.errorsTotal = 0;
        state.errorsByReason.clear();
        state.eventTimeStamps.length = 0;
    }
};