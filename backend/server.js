
const express = require("express");
const dotenv = require("dotenv");
const cors = require("cors");
const path = require("path");

dotenv.config({ path: path.join(__dirname, ".env") });

const app = express();
const PORT = process.env.PORT || 3000;

// Allow requests from your Netlify frontend
app.use(cors({
    origin: "https://spendwisers.netlify.app"
}));

// Backend health check
app.get("/", (req, res) => {
    res.json({ message: "SpendWiser backend is running!" });
});

// Product search API
app.get("/api/products", async (req, res) => {
    try {
        const query = req.query.q;

        if (!query || !query.trim()) {
            return res.status(400).json({
                error: "Please enter a product name"
            });
        }

        if (!process.env.SERPAPI_KEY) {
            return res.status(500).json({
                error: "SerpApi key is missing"
            });
        }

        const url = new URL("https://serpapi.com/search.json");

        url.searchParams.set("engine", "google_shopping");
        url.searchParams.set("q", query.trim());
        url.searchParams.set("api_key", process.env.SERPAPI_KEY);
        url.searchParams.set("gl", "in");
        url.searchParams.set("hl", "en");

        const response = await fetch(url);
        const data = await response.json();

        if (!response.ok || data.error) {
            console.error("SerpApi error:", data.error);
            return res.status(502).json({
                error: data.error || "Product search failed"
            });
        }

        res.json(data.shopping_results || []);

    } catch (error) {
        console.error("Server error:", error.message);
        res.status(500).json({
            error: "Unable to fetch products"
        });
    }
});

app.listen(PORT, "0.0.0.0", () => {
    console.log(`SpendWiser backend running on port ${PORT}`);
});
