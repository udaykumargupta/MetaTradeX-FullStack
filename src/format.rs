//! Number and JSON formatting helpers, so responses match what Jackson produced for the Java backend.
//!
//! * `money(d)`: 4 decimals, HALF_UP, plain (the demo module's `money()`): `1.23456` -> "1.2346", `2` -> "2.0000".
//! * `plain(d)`: trailing zeros stripped, never exponent notation (`stripTrailingZeros().toPlainString()`).
//! * `scale_half_up(d, dp)`: `BigDecimal.setScale(dp, RoundingMode.HALF_UP)`.
//! * `decimal_number` / `decimal_number_opt`: serde `with` modules writing a `Decimal` as a JSON number (Jackson
//!   wrote BigDecimal fields as numbers). Reading accepts a number or a string.
//! * `lenient_f64` / `lenient_i64` / `lenient_i32`: serde `deserialize_with` functions for Java primitives:
//!   null or missing -> 0, floats truncate into integers, numeric strings are parsed (Jackson's defaults).
//!
//! Dates: chrono's own serde formats already match Jackson's ISO output: `NaiveDateTime` (Java `LocalDateTime`)
//! -> "2025-01-31T10:20:30.123456", `NaiveDate` -> "2025-01-31", `DateTime<Utc>` (Java `Instant`) ->
//! "2025-01-31T10:20:30.123456Z".

use rust_decimal::prelude::ToPrimitive;
use rust_decimal::{Decimal, RoundingStrategy};
use serde::{Deserialize, Deserializer, Serializer};
use serde_json::Value;

/// `BigDecimal.setScale(dp, RoundingMode.HALF_UP)`: rounds half away from zero and pads to exactly `dp`
/// decimals.
pub fn scale_half_up(d: Decimal, dp: u32) -> Decimal {
    let mut r = d.round_dp_with_strategy(dp, RoundingStrategy::MidpointAwayFromZero);
    r.rescale(dp);
    if r.is_zero() {
        // BigDecimal has no negative zero: -0.00001 at 4 decimals is "0.0000", not "-0.0000".
        r.set_sign_positive(true);
    }
    r
}

/// 4 decimals, HALF_UP, plain: the demo module's `money()`.
pub fn money(d: Decimal) -> String {
    scale_half_up(d, 4).to_string()
}

/// Trailing zeros stripped, plain: `stripTrailingZeros().toPlainString()` ("1.500" -> "1.5", "0.000" -> "0").
pub fn plain(d: Decimal) -> String {
    let n = d.normalize();
    if n.is_zero() {
        "0".to_string()
    } else {
        n.to_string()
    }
}

/// A `Decimal` as a JSON number: whole values as integers, others as f64 (what a JavaScript client reads
/// either way). Use with `#[serde(with = "crate::format::decimal_number")]`.
pub mod decimal_number {
    use super::*;

    pub fn serialize<S: Serializer>(d: &Decimal, s: S) -> Result<S::Ok, S::Error> {
        if d.fract().is_zero() {
            if let Some(i) = d.to_i64() {
                return s.serialize_i64(i);
            }
        }
        s.serialize_f64(d.to_f64().unwrap_or(0.0))
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Decimal, D::Error> {
        <Decimal as Deserialize>::deserialize(d)
    }
}

/// `Option<Decimal>` as a JSON number or null. Use with `#[serde(with = "crate::format::decimal_number_opt")]`
/// (add `#[serde(default)]` when the field may be absent from input).
pub mod decimal_number_opt {
    use super::*;

    pub fn serialize<S: Serializer>(d: &Option<Decimal>, s: S) -> Result<S::Ok, S::Error> {
        match d {
            Some(v) => super::decimal_number::serialize(v, s),
            None => s.serialize_none(),
        }
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Decimal>, D::Error> {
        Option::<Decimal>::deserialize(d)
    }
}

/// A Java `double` field: null/missing -> 0.0, numeric strings parsed.
pub fn lenient_f64<'de, D: Deserializer<'de>>(d: D) -> Result<f64, D::Error> {
    let v: Option<Value> = Option::<Value>::deserialize(d)?;
    Ok(match v {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0),
        Some(Value::String(s)) => s.trim().parse::<f64>().unwrap_or(0.0),
        _ => 0.0,
    })
}

/// A Java `long` field: null/missing -> 0, floats truncated, numeric strings parsed.
pub fn lenient_i64<'de, D: Deserializer<'de>>(d: D) -> Result<i64, D::Error> {
    let v: Option<Value> = Option::<Value>::deserialize(d)?;
    Ok(match v {
        Some(Value::Number(n)) => match n.as_i64() {
            Some(i) => i,
            None => n.as_f64().map(|f| f as i64).unwrap_or(0),
        },
        Some(Value::String(s)) => {
            let t = s.trim();
            match t.parse::<i64>() {
                Ok(i) => i,
                Err(_) => t.parse::<f64>().map(|f| f as i64).unwrap_or(0),
            }
        }
        _ => 0,
    })
}

/// A Java `int` field: null/missing -> 0, floats truncated, numeric strings parsed.
pub fn lenient_i32<'de, D: Deserializer<'de>>(d: D) -> Result<i32, D::Error> {
    let v = lenient_i64(d)?;
    Ok(v.clamp(i32::MIN as i64, i32::MAX as i64) as i32)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Serialize;
    use std::str::FromStr;

    fn d(s: &str) -> Decimal {
        Decimal::from_str(s).unwrap()
    }

    #[test]
    fn money_is_four_decimals_half_up() {
        assert_eq!(money(d("1.23456")), "1.2346");
        assert_eq!(money(d("1.23455")), "1.2346");
        assert_eq!(money(d("-1.23455")), "-1.2346");
        assert_eq!(money(d("2")), "2.0000");
        assert_eq!(money(d("0.00004")), "0.0000");
        assert_eq!(money(d("-0.00004")), "0.0000");
    }

    #[test]
    fn plain_strips_trailing_zeros() {
        assert_eq!(plain(d("1.500")), "1.5");
        assert_eq!(plain(d("100")), "100");
        assert_eq!(plain(d("100.00")), "100");
        assert_eq!(plain(d("0.000")), "0");
        assert_eq!(plain(d("0.00000001")), "0.00000001");
    }

    #[derive(Serialize, Deserialize)]
    struct Row {
        #[serde(with = "decimal_number")]
        a: Decimal,
        #[serde(with = "decimal_number_opt", default)]
        b: Option<Decimal>,
    }

    #[test]
    fn decimals_as_numbers() {
        let v = serde_json::to_value(Row {
            a: d("100.00"),
            b: Some(d("1.5")),
        })
        .unwrap();
        assert_eq!(v, serde_json::json!({ "a": 100, "b": 1.5 }));
        let r: Row = serde_json::from_str(r#"{"a":"2.50"}"#).unwrap();
        assert_eq!(r.a, d("2.50"));
        assert_eq!(r.b, None);
        let r: Row = serde_json::from_str(r#"{"a":3.25,"b":null}"#).unwrap();
        assert_eq!(r.a, d("3.25"));
    }

    #[derive(Deserialize)]
    struct Prim {
        #[serde(default, deserialize_with = "lenient_f64")]
        x: f64,
        #[serde(default, deserialize_with = "lenient_i64")]
        y: i64,
        #[serde(default, deserialize_with = "lenient_i32")]
        z: i32,
    }

    #[test]
    fn lenient_primitives() {
        let p: Prim = serde_json::from_str(r#"{"x":null,"y":21000000.0,"z":"7"}"#).unwrap();
        assert_eq!(p.x, 0.0);
        assert_eq!(p.y, 21_000_000);
        assert_eq!(p.z, 7);
        let p: Prim = serde_json::from_str("{}").unwrap();
        assert_eq!(p.y, 0);
    }
}
