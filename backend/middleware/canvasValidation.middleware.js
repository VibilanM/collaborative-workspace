function isNumber(value) {
    return typeof value === "number" && Number.isFinite(value);
}

function validateShape(shape) {
    if (
        !shape ||
        typeof shape !== "object" ||
        typeof shape.id !== "string" ||
        shape.id.length === 0
    ) {
        return false;
    }

    if (shape.type === "rectangle" || shape.type === "diamond") {
        return (
            isNumber(shape.x) &&
            isNumber(shape.y) &&
            isNumber(shape.width) &&
            isNumber(shape.height) &&
            shape.width >= 0 &&
            shape.height >= 0
        );
    }

    if (shape.type === "circle") {
        return (
            isNumber(shape.x) &&
            isNumber(shape.y) &&
            isNumber(shape.radius) &&
            shape.radius >= 0
        );
    }

    if (shape.type === "line" || shape.type === "arrow") {
        return (
            isNumber(shape.x1) &&
            isNumber(shape.x2) &&
            isNumber(shape.y1) &&
            isNumber(shape.y2)
        );
    }

    if (shape.type === "freedraw") {
        return (
            Array.isArray(shape.points) &&
            shape.points.every(
                (pt) => Array.isArray(pt) && pt.length >= 2 && isNumber(pt[0]) && isNumber(pt[1])
            )
        );
    }

    if (shape.type === "text") {
        return (
            isNumber(shape.x) &&
            isNumber(shape.y) &&
            typeof shape.text === "string"
        );
    }

    return false;
}

export function validateCanvas(req, res, next) {
    const canvas = req.body;

    if (
        !canvas ||
        typeof canvas !== "object" ||
        Array.isArray(canvas) ||
        canvas.version !== 1 ||
        !Array.isArray(canvas.shapes)
    ) {
        return res.status(400).json({
            error: "Invalid canvas structure"
        });
    }

    if (canvas.shapes.length > 5000) {
        return res.status(400).json({
            error: "Canvas contains too many shapes"
        });
    }

    const ids = new Set();

    for (const shape of canvas.shapes) {
        if (!validateShape(shape)) {
            return res.status(400).json({
                error: "Invalid shape data"
            });
        }

        if (ids.has(shape.id)) {
            return res.status(400).json({
                error: "Duplicate shape ID"
            });
        }

        ids.add(shape.id);
    }

    next();
}