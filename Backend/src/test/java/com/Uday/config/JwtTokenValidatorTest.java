package com.Uday.config;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.mock.web.MockFilterChain;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.security.core.context.SecurityContextHolder;

import static org.junit.jupiter.api.Assertions.*;

class JwtTokenValidatorTest {

    private final JwtTokenValidator filter = new JwtTokenValidator();

    @AfterEach
    void clear() {
        SecurityContextHolder.clearContext();
    }

    private MockFilterChain run(String header) throws Exception {
        MockHttpServletRequest request = new MockHttpServletRequest("GET", "/coins/details/bitcoin");
        if (header != null) request.addHeader(JwtConstant.JWT_HEADER, header);
        MockFilterChain chain = new MockFilterChain();
        filter.doFilter(request, new MockHttpServletResponse(), chain);
        return chain;
    }

    @Test
    void validTokenAuthenticatesTheRequest() throws Exception {
        String jwt = JwtProvider.generateToken(
                new org.springframework.security.authentication.UsernamePasswordAuthenticationToken("a@b.c", null, java.util.List.of()));
        MockFilterChain chain = run("Bearer " + jwt);
        assertNotNull(chain.getRequest());
        assertEquals("a@b.c", SecurityContextHolder.getContext().getAuthentication().getName());
    }

    @Test
    void badTokensLeaveTheRequestAnonymousAndCarryOn() throws Exception {
        for (String header : new String[]{null, "Bearer null", "Bearer not.a.jwt", "Basic abc", "Bearer"}) {
            MockFilterChain chain = run(header);
            assertNotNull(chain.getRequest(), "the request went on for " + header);
            assertNull(SecurityContextHolder.getContext().getAuthentication(), "anonymous for " + header);
        }
    }
}
