import { useState } from "react";
import { useForm } from "react-hook-form";
import { useDispatch, useSelector } from "react-redux";
import { useLocation, useNavigate } from "react-router-dom";
import { login } from "@/State/Auth/Action";
import { AuthInput, FormNote, SubmitButton } from "./AuthField";

const SigninForm = () => {
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const { state } = useLocation();
  const { loading, error } = useSelector((s) => s.auth);
  const [tried, setTried] = useState(false); // show a failure only for this form's own attempt
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm({ defaultValues: { email: "", password: "" } });

  const onSubmit = (data) => {
    setTried(true);
    dispatch(login({ data, navigate, next: state?.from }));
  };

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-5" noValidate>
      <AuthInput
        label="Email"
        type="email"
        autoComplete="email"
        placeholder="you@example.com"
        error={errors.email?.message}
        {...register("email", { required: "Enter your email" })}
      />
      <AuthInput
        label="Password"
        type="password"
        autoComplete="current-password"
        placeholder="Password"
        error={errors.password?.message}
        {...register("password", { required: "Enter your password" })}
      />
      <div className="flex justify-end -mt-2">
        <button type="button" onClick={() => navigate("/forgot-password")} className="text-[13px] text-[#f7a600] hover:underline">
          Forgot password?
        </button>
      </div>
      <FormNote error>{tried && !loading && error ? "Couldn't log in. Check your email and password." : null}</FormNote>
      <SubmitButton loading={loading && tried}>Log in</SubmitButton>
      <p className="text-center text-[13px] text-[#71757a]">
        New to MetaTradeX?{" "}
        <button type="button" onClick={() => navigate("/signup", { state, replace: true })} className="text-[#f7a600] hover:underline">
          Create an account
        </button>
      </p>
    </form>
  );
};

export default SigninForm;
