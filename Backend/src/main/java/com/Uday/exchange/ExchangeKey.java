package com.Uday.exchange;

import com.Uday.model.User;
import com.fasterxml.jackson.annotation.JsonIgnore;
import jakarta.persistence.*;
import lombok.Getter;
import lombok.Setter;

import java.time.Instant;

/** A user's connected exchange testnet API key. The secret is stored only encrypted (see {@link KeyCipher}). */
@Entity
@Table(name = "exchange_key")
@Getter
@Setter
public class ExchangeKey {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    @JsonIgnore
    @OneToOne(optional = false)
    @JoinColumn(name = "user_id", nullable = false, unique = true)
    private User user;

    @JsonIgnore
    @Column(nullable = false, length = 128)
    private String apiKey;

    @JsonIgnore
    @Column(nullable = false, length = 1024)
    private String secretEncrypted;

    /** What the key may do, as the exchange reported it when connected (e.g. "ContractTrade, Spot"). */
    @Column(length = 512)
    private String permissions;

    private Instant connectedAt;

    /** The encryption context: binds the secret to its owner. */
    public static String context(Long userId) {
        return "bybit-testnet:user:" + userId;
    }
}
