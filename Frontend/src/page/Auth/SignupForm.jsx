import { useForm } from "react-hook-form";
import { useDispatch, useSelector } from "react-redux";
import { useNavigate } from "react-router-dom";
import { register as signup } from "@/State/Auth/Action";
import { AuthInput, SubmitButton } from "./AuthField";

const SignupForm = () => {
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const { loading } = useSelector((s) => s.auth);
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm({ defaultValues: { fullName: "", email: "", password: "" } });

  const onSubmit = (data) => {
    dispatch(signup(data));
    navigate("/");
  };

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-5" noValidate>
      <AuthInput
        label="Full name"
        autoComplete="name"
        placeholder="Your name"
        error={errors.fullName?.message}
        {...register("fullName", { required: "Enter your name" })}
      />
      <AuthInput
        label="Email"
        type="email"
        autoComplete="email"
        placeholder="you@example.com"
        error={errors.email?.message}
        {...register("email", {
          required: "Enter your email",
          pattern: { value: /^\S+@\S+\.\S+$/, message: "Enter a valid email" },
        })}
      />
      <AuthInput
        label="Password"
        type="password"
        autoComplete="new-password"
        placeholder="At least 6 characters"
        error={errors.password?.message}
        {...register("password", {
          required: "Choose a password",
          minLength: { value: 6, message: "Use at least 6 characters" },
        })}
      />
      <SubmitButton loading={loading}>Create account</SubmitButton>
      <p className="text-center text-[13px] text-[#71757a]">
        Already have an account?{" "}
        <button type="button" onClick={() => navigate("/signin")} className="text-[#f7a600] hover:underline">
          Log in
        </button>
      </p>
    </form>
  );
};

export default SignupForm;
