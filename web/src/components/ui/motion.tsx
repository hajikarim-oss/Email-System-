import React, { useEffect, useState } from "react";
import { motion, useSpring } from "framer-motion";
import { cn } from "@/lib/utils";

/** Signature TBM editorial easing — crisp deceleration, zero rubbery bounce */
export const TBM_EASE: [number, number, number, number] = [0.16, 1, 0.3, 1];

/** Signature TBM spring for sliding layoutId pills & tactile switches */
export const TBM_SPRING = {
    type: "spring" as const,
    stiffness: 440,
    damping: 34,
    mass: 0.85,
};

/**
 * AnimatedNumber — GPU-friendly rolling tabular counter.
 * Smoothly interpolates whenever `value` changes (e.g. 7d -> 30d, team switch, or live telemetry tick).
 */
export function AnimatedNumber({
    value,
    prefix = "",
    suffix = "",
    decimals = 0,
    className,
}: {
    value: number | null | undefined;
    prefix?: string;
    suffix?: string;
    decimals?: number;
    className?: string;
}) {
    const safeVal = Number.isFinite(Number(value)) ? Number(value) : 0;
    const spring = useSpring(safeVal, { stiffness: 180, damping: 26, mass: 0.7 });
    const [display, setDisplay] = useState<string>(() =>
        decimals > 0
            ? safeVal.toFixed(decimals)
            : Math.round(safeVal).toLocaleString("en-US")
    );

    useEffect(() => {
        spring.set(safeVal);
    }, [safeVal, spring]);

    useEffect(() => {
        const unsub = spring.on("change", (latest) => {
            setDisplay(
                decimals > 0
                    ? latest.toFixed(decimals)
                    : Math.round(latest).toLocaleString("en-US")
            );
        });
        return () => unsub();
    }, [spring, decimals]);

    return (
        <span className={cn("tabular-nums", className)}>
            {prefix}
            {display}
            {suffix}
        </span>
    );
}

/**
 * PageTransition — Crisp 180ms route crossfade + 6px settle.
 * Never blocks interaction; always animates via GPU-only transform & opacity.
 */
export function PageTransition({
    routeKey,
    children,
    className,
}: {
    routeKey: string;
    children: React.ReactNode;
    className?: string;
}) {
    return (
        <motion.div
            key={routeKey}
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.18, ease: TBM_EASE }}
            className={cn("min-h-full", className)}
        >
            {children}
        </motion.div>
    );
}

/**
 * StaggerGroup & StaggerItem — Crisp 25ms cascade for cards & rows.
 */
export function StaggerGroup({
    children,
    className,
}: {
    children: React.ReactNode;
    className?: string;
}) {
    return (
        <motion.div
            initial="hidden"
            animate="visible"
            variants={{
                hidden: {},
                visible: { transition: { staggerChildren: 0.03 } },
            }}
            className={className}
        >
            {children}
        </motion.div>
    );
}

export function StaggerItem({
    children,
    className,
}: {
    children: React.ReactNode;
    className?: string;
}) {
    return (
        <motion.div
            variants={{
                hidden: { opacity: 0, y: 8 },
                visible: { opacity: 1, y: 0, transition: { duration: 0.28, ease: TBM_EASE } },
            }}
            className={className}
        >
            {children}
        </motion.div>
    );
}
