package com.Uday.demo;

import org.springframework.data.domain.Pageable;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

import java.util.List;
import java.util.Optional;

public interface DemoOrderRepository extends JpaRepository<DemoOrder, Long> {

    /** The user's orders with a status (New: the open orders), oldest first. */
    List<DemoOrder> findByUserIdAndStatusOrderByIdAsc(Long userId, String status);

    /** The history (everything but open orders), by last change, newest first. */
    @Query("select o from DemoOrder o where o.userId = :userId and o.category = :category and o.status <> 'New'"
            + " order by coalesce(o.updatedAt, o.createdAt) desc, o.id desc")
    List<DemoOrder> findHistory(@Param("userId") Long userId, @Param("category") String category, Pageable page);

    @Query("select o from DemoOrder o where o.userId = :userId and o.category = :category and o.symbol = :symbol"
            + " and o.status <> 'New' order by coalesce(o.updatedAt, o.createdAt) desc, o.id desc")
    List<DemoOrder> findHistoryBySymbol(@Param("userId") Long userId, @Param("category") String category,
                                        @Param("symbol") String symbol, Pageable page);

    Optional<DemoOrder> findByOrderIdAndUserId(String orderId, Long userId);

    /** Every market with open orders, with whose they are (for the matcher). */
    @Query("select distinct new com.Uday.demo.DemoMarketRef(o.userId, o.category, o.symbol) from DemoOrder o where o.status = 'New'")
    List<DemoMarketRef> findOpenMarkets();

    /** The markets one user has open orders in (read without the account lock). */
    @Query("select distinct new com.Uday.demo.DemoMarketRef(o.userId, o.category, o.symbol) from DemoOrder o"
            + " where o.userId = :userId and o.status = 'New'")
    List<DemoMarketRef> findOpenMarketsOf(@Param("userId") Long userId);

    List<DemoOrder> findByUserIdAndCategoryAndSymbolOrderByIdDesc(Long userId, String category, String symbol, Pageable page);

    List<DemoOrder> findByUserIdAndCategoryOrderByIdDesc(Long userId, String category, Pageable page);

    void deleteByUserId(Long userId);
}
