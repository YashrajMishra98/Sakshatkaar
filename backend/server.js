require('dotenv').config();

const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const express = require('express');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const User = require('./models/User');
const Session = require('./models/Session');
const { authenticateToken } = require('./middlewares/authMiddleware');
const { executeInference } = require('./utils/aiEngine');
const { generateDynamicPrompt } = require('./utils/aiEngine');
const { evaluateFullSession } = require('./utils/aiEngine');

const app = express();
app.use(express.json());
app.use(cors({ origin:"*" }));

const PORT = process.env.PORT || 8000;
app.listen(PORT, () => {
    console.log(`Server is ALIVE and running on port ${PORT}`);
});

const mongoURI = process.env.MONGODB_URI;

if (!mongoURI) {
    console.error("❌ CRITICAL ERROR: MONGODB_URI is completely missing from environment variables!");
} else {
    mongoose.connect(mongoURI)
    .then(() => {
        console.log("✅ MongoDB successfully connected!");
    })
    .catch(err => {
        console.error("❌ MongoDB connection failed:", err.message);
    });
}

// Create Account
app.post("/create-account", async(req, res) => {
    const {fullName, email, password} = req.body;
    if(!fullName || !email || !password) {
        return res.status(400).json({ 
            error: true, message: "All fields are required"
        });
    }

    const isUser = await User.findOne({ email });
    if(isUser) {
        return res.status(400).json({ error: true, message: "Email already exists" });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const user = new User({
        fullName,
        email,
        password: hashedPassword
    });
    await user.save();

    const accessToken = jwt.sign({ id: user._id }, process.env.ACCESS_TOKEN_SECRET, { expiresIn: "2d" });
    res.status(201).json({ 
        error: false, user: { fullName: user.fullName, email: user.email }, message: "Account created successfully", accessToken
     });

});

// Get User
app.get("/get-user", authenticateToken, async(req, res) => {
    const { id } = req.user;
    const user = await User.findOne({ _id: id });

    if(!user) {
        return res.status(401).json({ error: true, message: "User not found" });
    }

    return res.json({ error: false, user: { fullName: user.fullName, email: user.email } });
});

// Login
app.post("/login", async(req, res) => {
    const {email, password} = req.body;
    if(!email || !password) {
        return res.status(400).json({ 
            error: true, message: "All fields are required"
        });
    }

    const user = await User.findOne({ email });
    if(!user) {
        return res.status(400).json({ error: true, message: "Email not exists" });
    }

    const isPasswordValid = await bcrypt.compare(password, user.password);
    if(!isPasswordValid) {
        return res.status(400).json({ error: true, message: "Invalid Credentials" });
    }

    const accessToken = jwt.sign({ id: user._id }, process.env.ACCESS_TOKEN_SECRET, { expiresIn: "2d" });
     
    res.status(200).json({ 
        error: false, user: { fullName: user.fullName, email: user.email }, message: "Login successful", accessToken
     });
});

// Mount this endpoint below your /get-user route
app.post("/submit-answer", authenticateToken, async (req, res) => {
    const { questionPrompt, candidateResponse } = req.body;
    
    // Map the authenticated user's ID to the candidateId in your Session schema
    const candidateId = req.user.id; 

    if (!questionPrompt || !candidateResponse) {
        return res.status(400).json({ 
            error: true, 
            message: "Missing mandatory payload parameters." 
        });
    }

    try {
        // 1. Execute LLM Inference
        const aiMetrics = await executeInference(questionPrompt, candidateResponse);

        // 2. Compute the weighted operational metric
        const hireabilityIndex = Math.round(
            (aiMetrics.keywordDensity * 0.4) + 
            (aiMetrics.logicalStructure * 0.4) + 
            (aiMetrics.confidenceMarker * 0.2)
        );

        const consolidatedEvaluation = { 
            ...aiMetrics, 
            hireabilityIndex 
        };

        // 3. Commit to MongoDB
        const sessionRecord = new Session({
            candidateId,
            questionPrompt,
            candidateResponse,
            aiEvaluation: consolidatedEvaluation
        });

        await sessionRecord.save();

        // 4. Dispatch Telemetry to Client
        return res.status(200).json({
            error: false,
            message: "Evaluation pipeline executed successfully.",
            data: sessionRecord
        });

    } catch (error) {
        console.error("Pipeline Execution Error:", error);
        return res.status(500).json({ 
            error: true, 
            message: "Internal server failure during the evaluation phase." 
        });
    }
});

// Fetch Historical Telemetry
app.get("/sessions", authenticateToken, async (req, res) => {
    try {
        const candidateId = req.user.id;
        // Retrieve and sort by newest first
        const pastSessions = await Session.find({ candidateId }).sort({ timestamp: -1 });
        
        return res.status(200).json({
            error: false,
            message: "Telemetry retrieved successfully.",
            data: pastSessions
        });
    } catch (error) {
        console.error("Aggregation Failure:", error);
        return res.status(500).json({ 
            error: true, 
            message: "Internal server failure during data retrieval." 
        });
    }
});

app.post("/generate-question", authenticateToken, async (req, res) => {
    const { topic, difficulty } = req.body;
    
    if (!topic || !difficulty) {
        return res.status(400).json({ error: true, message: "Missing parameters." });
    }

    try {
        const question = await generateDynamicPrompt(topic, difficulty);
        return res.status(200).json({ error: false, question: question });
    } catch (error) {
        // EXPLICIT LOGGING MANDATORY
        console.error("GROQ API INGESTION FAILURE:", error); 
        return res.status(500).json({ error: true, message: "Server failure during generation." });
    }
});

// Add to backend/server.js
const { processInterviewTurn } = require('./utils/aiEngine'); // Update import

app.post("/interview-turn", authenticateToken, async (req, res) => {
    const { topic, difficulty, duration, conversationHistory, isFinalTurn } = req.body;

    // Diagnostic guardrail
    if (!conversationHistory || !Array.isArray(conversationHistory)) {
        console.error("Payload Validation Failure: conversationHistory is missing or invalid.");
        return res.status(400).json({ error: true, message: "Invalid transcript array." });
    }

    try {
        const aiResponse = await processInterviewTurn(topic, difficulty, duration, conversationHistory, isFinalTurn);
        return res.status(200).json({ error: false, response: aiResponse });
    } catch (error) {
        // CRITICAL: Expose the stack trace to the terminal
        console.error("Interview Turn Execution Failure:", error);
        return res.status(500).json({ error: true, message: "Dialogue processing failed." });
    }
});

app.post("/submit-session", authenticateToken, async (req, res) => {
    const { topic, difficulty, duration, conversationHistory } = req.body;
    
    if (!conversationHistory || conversationHistory.length === 0) {
        return res.status(400).json({ error: true, message: "Empty transcript payload." });
    }

    try {
        // 1. Process aggregate AI evaluation
        const evaluationMetrics = await evaluateFullSession(topic, difficulty, conversationHistory);
        
        // 2. Format title for the dashboard UI
        const sessionTitle = `${topic} (${difficulty} - ${duration} Min Session)`;

        // 3. Persist to Database
        const newSession = new Session({
            candidateId: req.user.id, // <-- MANDATORY PATCH: Schema alignment
            questionPrompt: sessionTitle,
            candidateResponse: "Multi-turn dialogue transcript archived.",
            aiEvaluation: {
                hireabilityIndex: evaluationMetrics.hireabilityIndex,
                keywordDensity: evaluationMetrics.keywordDensity,
                logicalStructure: evaluationMetrics.logicalStructure,
                confidenceMarker: evaluationMetrics.confidenceMarker,
                feedback: evaluationMetrics.feedback
            },
            timestamp: new Date()
        });

        await newSession.save();
        return res.status(200).json({ error: false, message: "Telemetry committed successfully." });

    } catch (error) {
        console.error("Session Commit Failure:", error);
        return res.status(500).json({ error: true, message: "Failed to evaluate and persist session data." });
    }
});