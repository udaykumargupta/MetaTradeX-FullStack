package com.Uday.demo;

import jakarta.persistence.*;
import lombok.Getter;
import lombok.Setter;

import java.math.BigDecimal;
import java.time.Instant;

/**
 * An open demo position: on a perpetual (category linear) a long (side Buy) or a short (side Sell) with its
 * leverage; on a spot market (category spot) the coins held (always side Buy, leverage 1).
 */
@Entity
@Table(name = "demo_position", uniqueConstraints = @UniqueConstraint(columnNames = {"user_id", "category", "symbol"}))
@Getter
@Setter
public class DemoPosition {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    @Column(name = "user_id", nullable = false)
    private Long userId;

    @Column(nullable = false, length = 8)
    private String category;

    @Column(nullable = false, length = 32)
    private String symbol;

    /** The coin traded (BTC for BTCUSDT): the balance lists spot holdings by it. */
    @Column(nullable = false, length = 24)
    private String base;

    @Column(nullable = false, length = 4)
    private String side;

    @Column(nullable = false, precision = 30, scale = 10)
    private BigDecimal size;

    @Column(nullable = false, precision = 30, scale = 10)
    private BigDecimal avgPrice;

    @Column(nullable = false)
    private int leverage;

    /** Take profit and stop loss trigger prices for the whole position (null: none). */
    @Column(precision = 30, scale = 10)
    private BigDecimal takeProfit;

    @Column(precision = 30, scale = 10)
    private BigDecimal stopLoss;

    /** When the take profit / stop loss last changed: a quote read before that doesn't trigger them. */
    private Instant tpslUpdatedAt;

    /**
     * When the side, size or average price last changed (null on old rows): a quote read before that neither
     * liquidates the position nor fires its take profit / stop loss.
     */
    private Instant updatedAt;
}
