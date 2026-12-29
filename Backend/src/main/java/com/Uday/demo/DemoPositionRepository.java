package com.Uday.demo;

import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

import java.util.List;
import java.util.Optional;

public interface DemoPositionRepository extends JpaRepository<DemoPosition, Long> {

    List<DemoPosition> findByUserIdOrderByIdAsc(Long userId);

    Optional<DemoPosition> findByUserIdAndCategoryAndSymbol(Long userId, String category, String symbol);

    /** Every perpetual position's market, with whose it is (for the matcher: TP/SL and liquidation). */
    @Query("select distinct new com.Uday.demo.DemoMarketRef(p.userId, p.category, p.symbol) from DemoPosition p where p.category = 'linear'")
    List<DemoMarketRef> findLinearMarkets();

    /** The markets one user holds positions in (read without the account lock). */
    @Query("select distinct new com.Uday.demo.DemoMarketRef(p.userId, p.category, p.symbol) from DemoPosition p where p.userId = :userId")
    List<DemoMarketRef> findMarketsOf(@Param("userId") Long userId);

    void deleteByUserId(Long userId);
}
