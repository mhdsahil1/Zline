import Navbar from "@/components/landing/Navbar";
import Hero from "@/components/landing/Hero";
import Features from "@/components/landing/Features";
import ProductShowcase from "@/components/landing/ProductShowcase";
import Security from "@/components/landing/Security";
import About from "@/components/landing/About";
import Cta from "@/components/landing/Cta";
import Footer from "@/components/landing/Footer";

export default function LandingPage() {
  return (
    <div className="dark min-h-screen bg-[#000000] text-white flex flex-col selection:bg-blue-600 selection:text-white antialiased">
      <Navbar />
      <main id="main-content" className="flex-1 bg-[#000000]">
        <Hero />
        <Features />
        <ProductShowcase />
        <Security />
        <About />
        <Cta />
      </main>
      <Footer />
    </div>
  );
}
