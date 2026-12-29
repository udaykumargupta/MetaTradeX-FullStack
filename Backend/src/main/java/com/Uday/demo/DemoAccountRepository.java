package com.Uday.demo;

import jakarta.persistence.LockModeType;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Lock;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

import java.util.Optional;

public interface DemoAccountRepository extends JpaRepository<DemoAccount, Long> {

    /** The account, locked until the transaction ends: two orders at once settle one after the other. */
    @Lock(LockModeType.PESSIMISTIC_WRITE)
    @Query("select a from DemoAccount a where a.user.id = :userId")
    Optional<DemoAccount> lockByUserId(@Param("userId") Long userId);

    /** Whether the user has an account yet (no lock). */
    @Query("select count(a) > 0 from DemoAccount a where a.user.id = :userId")
    boolean existsByUserId(@Param("userId") Long userId);
}
