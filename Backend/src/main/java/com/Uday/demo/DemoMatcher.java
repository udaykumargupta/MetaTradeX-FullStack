package com.Uday.demo;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import java.util.*;

/**
 * Keeps demo accounts moving while nobody is looking: about once a second (demo.matcher.delay-ms) it reads the
 * live quote of every market with open orders or perpetual positions, once per market and side by side (through
 * the service's quote pool, waiting about 1.5 s at most), and processes each account involved in its own
 * transaction (resting orders fill, TP/SL fire, positions are liquidated). One account's failure is logged and
 * doesn't stop the others; when the accounts can't be listed at all (database down) the first failure is logged
 * at WARN and the recovery at INFO, not a stack trace every second. Off with demo.matcher.enabled=false.
 */
@Component
@ConditionalOnProperty(name = "demo.matcher.enabled", havingValue = "true", matchIfMissing = true)
public class DemoMatcher {

    private static final Logger log = LoggerFactory.getLogger(DemoMatcher.class);

    private final DemoTradingService demo;
    /** The last run couldn't list the accounts (logged once). Runs are one at a time, on the scheduler's thread. */
    private boolean down;

    public DemoMatcher(DemoTradingService demo) {
        this.demo = demo;
    }

    /** Not transactional itself: each account is processed in a transaction of its own. */
    @Scheduled(fixedDelayString = "${demo.matcher.delay-ms:1000}")
    public void run() {
        List<DemoMarketRef> watch;
        try {
            watch = demo.watchList();
        } catch (RuntimeException e) {
            if (!down) {
                down = true;
                log.warn("Demo matcher: can't list the accounts to process: {} (trying again every run)", e.toString());
            }
            return;
        }
        if (down) {
            down = false;
            log.info("Demo matcher: listing the accounts to process works again");
        }
        if (watch.isEmpty()) {
            return;
        }
        Map<String, DemoQuotes.Quote> qs = demo.fetchQuotes(watch); // a market without a price is left out
        SortedSet<Long> users = new TreeSet<>();
        for (DemoMarketRef r : watch) {
            if (qs.containsKey(r.key())) {
                users.add(r.userId());
            }
        }
        for (Long userId : users) {
            try {
                demo.match(userId, qs);
            } catch (RuntimeException e) {
                log.warn("Demo matcher: processing user {} failed: {}", userId, e.toString());
            }
        }
    }
}
