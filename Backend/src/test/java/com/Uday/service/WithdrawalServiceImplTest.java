package com.Uday.service;

import com.Uday.domain.WalletTransactionType;
import com.Uday.domain.WithdrawalStatus;
import com.Uday.model.User;
import com.Uday.model.Wallet;
import com.Uday.model.Withdrawal;
import com.Uday.repository.WithdrawalRepository;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.InjectMocks;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

import java.util.Optional;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

@ExtendWith(MockitoExtension.class)
class WithdrawalServiceImplTest {

    @Mock private WithdrawalRepository withdrawalRepository;
    @Mock private WalletService walletService;
    @Mock private TransactionService transactionService;
    @InjectMocks private WithdrawalServiceImpl service;

    private Withdrawal pending(User requester) {
        Withdrawal w = new Withdrawal();
        w.setId(9L);
        w.setAmount(250L);
        w.setUser(requester);
        w.setStatus(WithdrawalStatus.PENDING);
        when(withdrawalRepository.findById(9L)).thenReturn(Optional.of(w));
        return w;
    }

    private static User user(long id) {
        User u = new User();
        u.setId(id);
        return u;
    }

    @Test
    void approvingMarksItPaidAndMovesNoMoney() throws Exception {
        Withdrawal w = pending(user(1));
        when(withdrawalRepository.save(w)).thenReturn(w);

        assertEquals(WithdrawalStatus.SUCCESS, service.proceedWithdrawal(9L, true).getStatus());
        verify(walletService, never()).addBalance(any(), anyLong());
    }

    @Test
    void decliningRefundsTheRequesterNotTheReviewer() throws Exception {
        User requester = user(1);
        Withdrawal w = pending(requester);
        Wallet requesterWallet = new Wallet();
        when(withdrawalRepository.save(w)).thenReturn(w);
        when(walletService.getUserWallet(requester)).thenReturn(requesterWallet);

        assertEquals(WithdrawalStatus.DECLINE, service.proceedWithdrawal(9L, false).getStatus());
        verify(walletService).addBalance(requesterWallet, 250L);
        verify(transactionService).createTransaction(eq(requesterWallet), eq(WalletTransactionType.ADD_MONEY), eq(9L), any(), eq(250L));
    }

    @Test
    void aProcessedWithdrawalCannotBeProcessedAgain() {
        Withdrawal w = pending(user(1));
        w.setStatus(WithdrawalStatus.DECLINE);

        ResponseStatusException e = assertThrows(ResponseStatusException.class, () -> service.proceedWithdrawal(9L, false));
        assertEquals(HttpStatus.CONFLICT, e.getStatusCode());
        verify(walletService, never()).addBalance(any(), anyLong());
    }

    @Test
    void unknownWithdrawalIsNotFound() {
        when(withdrawalRepository.findById(5L)).thenReturn(Optional.empty());
        ResponseStatusException e = assertThrows(ResponseStatusException.class, () -> service.proceedWithdrawal(5L, true));
        assertEquals(HttpStatus.NOT_FOUND, e.getStatusCode());
    }
}
